/**
 * Lists every domain straight from the registrar APIs.
 *
 *   npm run domains                        # table
 *   npm run domains -- --json              # machine-readable
 *   npm run domains -- --csv > domains.csv
 *   npm run domains -- --registrar ionos --details
 *
 * No server and no database: this calls the same adapters a sync uses, with
 * credentials from `.env` / `.env.local` (`vercel env pull .env.local` fetches
 * them even while the deployment is paused). Output goes to stdout; anything
 * diagnostic goes to stderr so piping stays clean.
 */
import { parseArgs } from 'node:util';
import pLimit from 'p-limit';
import type { RegistrarAccountRow } from '../db/schema.js';
import { REGISTRAR_ACCOUNT_SPECS, registrarAccountSpecs } from '../db/provision.js';
import { isMockMode, registrarConcurrency } from '../env.js';
import { logger } from '../lib/logger.js';
import { createRegistrar } from '../registrars/registry.js';
import { RegistrarError, type RegistrarDomainSummary } from '../registrars/types.js';

const USAGE = `Usage: npm run domains -- [options]

  --json                 Print JSON instead of a table
  --csv                  Print CSV instead of a table
  --registrar <kind>     Only this registrar (ionos | godaddy); repeatable
  --details              Fetch each domain's detail record (slower; gives
                         IONOS's authoritative expiry and auto-renew)
  --mock                 Allow MOCK_REGISTRAR=1 (prints the fixture portfolio)
  --verbose              Show registrar logs on stderr
  -h, --help             Show this help`;

interface Row extends RegistrarDomainSummary {
  registrar: string;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parse() {
  try {
    return parseArgs({
      options: {
        json: { type: 'boolean', default: false },
        csv: { type: 'boolean', default: false },
        registrar: { type: 'string', multiple: true },
        details: { type: 'boolean', default: false },
        mock: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
    }).values;
  } catch (error) {
    fail(`${(error as Error).message}\n\n${USAGE}`);
  }
}

function expiryOf(row: RegistrarDomainSummary): Date | null {
  return row.expirationDate ?? row.setToExpireOn ?? null;
}

function day(date: Date | null | undefined): string {
  return date ? date.toISOString().slice(0, 10) : '';
}

function yesNo(value: boolean | null | undefined): string {
  return value == null ? '' : value ? 'yes' : 'no';
}

function statusOf(row: RegistrarDomainSummary): string {
  return [row.provisioningStatus, row.transferStatus, row.processStatus]
    .filter((part): part is string => Boolean(part))
    .join(', ');
}

const COLUMNS: Array<[header: string, value: (row: Row) => string]> = [
  ['registrar', (row) => row.registrar],
  ['domain', (row) => row.name],
  ['expires', (row) => day(expiryOf(row))],
  ['auto_renew', (row) => yesNo(row.autoRenew)],
  ['status', (row) => statusOf(row)],
];

function toTable(rows: Row[]): string {
  const cells = [COLUMNS.map(([header]) => header), ...rows.map((row) => COLUMNS.map(([, value]) => value(row)))];
  const widths = COLUMNS.map((_, i) => Math.max(...cells.map((line) => line[i]!.length)));
  return cells.map((line) => line.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function toCsv(rows: Row[]): string {
  const lines = [COLUMNS.map(([header]) => header), ...rows.map((row) => COLUMNS.map(([, value]) => value(row)))];
  return lines.map((line) => line.map(csvCell).join(',')).join('\r\n');
}

function describeError(error: unknown): string {
  if (error instanceof RegistrarError) {
    const status = error.httpStatus ? ` HTTP ${error.httpStatus}` : '';
    return `${error.kind}${status}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

async function main() {
  const args = parse();
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (args.json && args.csv) fail('Pick one of --json or --csv.');

  // Registrar retries and debug lines would otherwise interleave with stdout.
  logger.level = args.verbose ? 'debug' : 'silent';

  const wanted = args.registrar?.map((kind) => kind.toLowerCase());
  const unknown = wanted?.filter((kind) => !REGISTRAR_ACCOUNT_SPECS.some((spec) => spec.kind === kind));
  if (unknown?.length) {
    fail(`Unknown registrar: ${unknown.join(', ')}. Known: ${REGISTRAR_ACCOUNT_SPECS.map((s) => s.kind).join(', ')}.`);
  }

  if (isMockMode && !args.mock) {
    fail(
      'MOCK_REGISTRAR is on, so this would list fixture domains, not your real ones.\n' +
        'Set MOCK_REGISTRAR=0 in .env.local (or .env), or pass --mock if fixtures are what you want.',
    );
  }

  const specs = registrarAccountSpecs().filter((spec) => !wanted || wanted.includes(spec.kind));
  const configured = specs.filter((spec) => {
    if (isMockMode) return spec.alsoWhenMock;
    const missing = spec.requiredEnv.filter((name) => !process.env[name]?.trim());
    if (missing.length) process.stderr.write(`Skipping ${spec.label}: ${missing.join(', ')} not set.\n`);
    return missing.length === 0;
  });
  if (configured.length === 0) {
    fail('No registrar credentials found. Run `vercel env pull .env.local` or fill in .env.');
  }

  let failed = false;
  const results = await Promise.allSettled(
    configured.map(async (spec) => {
      // Only the fields `createRegistrar` reads are meaningful; this account
      // never touches the database.
      const account = {
        id: `cli-${spec.kind}`,
        kind: spec.kind,
        label: spec.label,
        credentialRef: spec.credentialRef,
        tenantId: spec.tenantId(),
        isEnabled: true,
        lastSyncAt: null,
        lastSyncStatus: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as RegistrarAccountRow;
      const registrar = createRegistrar(account);
      const summaries = await registrar.listDomains();
      if (!args.details) return summaries.map((s): Row => ({ ...s, registrar: spec.label }));

      const limit = pLimit(registrarConcurrency);
      return Promise.all(
        summaries.map((summary) =>
          limit(async (): Promise<Row> => {
            try {
              const { raw: _raw, ...detail } = await registrar.getDomainDetail(summary.registrarDomainId);
              return { ...summary, ...detail, registrar: spec.label };
            } catch (error) {
              failed = true;
              process.stderr.write(`${spec.label}: detail for ${summary.name} failed — ${describeError(error)}\n`);
              return { ...summary, registrar: spec.label };
            }
          }),
        ),
      );
    }),
  );

  const rows: Row[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') rows.push(...result.value);
    else {
      failed = true;
      process.stderr.write(`${configured[i]!.label} failed — ${describeError(result.reason)}\n`);
    }
  });

  // Soonest expiry first; unknown expiry last, then alphabetical.
  rows.sort((a, b) => {
    const ea = expiryOf(a)?.getTime() ?? Infinity;
    const eb = expiryOf(b)?.getTime() ?? Infinity;
    return ea - eb || a.name.localeCompare(b.name);
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  } else if (args.csv) {
    process.stdout.write(`${toCsv(rows)}\r\n`);
  } else {
    process.stdout.write(`${toTable(rows)}\n`);
    const counts = configured
      .map((spec) => `${spec.label}: ${rows.filter((row) => row.registrar === spec.label).length}`)
      .join(', ');
    process.stderr.write(`\n${rows.length} domains (${counts})\n`);
  }

  process.exitCode = failed ? 1 : 0;
}

main().catch((error: unknown) => fail(describeError(error)));
