// F3: Postgres dump, scratch restore, and exact per-table row-count verification.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Sql } from 'postgres';

const execFileAsync = promisify(execFile);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type TableRowCounts = Record<string, number>;

export interface RowCountMismatch {
  readonly table: string;
  readonly expected: number | null;
  readonly actual: number | null;
}

export interface PgCommandRunner {
  dump(): Promise<Buffer>;
  restore(sqlDump: Buffer): Promise<void>;
}

function quoteIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`refusing unusual SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

/**
 * Counts rows in every base table across the requested schemas (default `public` and `telemetry`).
 * Must be called with a role that sees every tenant's rows (e.g. `postgres` superuser).
 */
export async function collectTableRowCounts(
  sql: Sql,
  schemas: readonly string[] = ['public', 'telemetry'],
): Promise<TableRowCounts> {
  const tables = await sql<{ table_schema: string; table_name: string }[]>`
    SELECT table_schema, table_name
      FROM information_schema.tables
     WHERE table_schema = ANY(${[...schemas]})
       AND table_type = 'BASE TABLE'
     ORDER BY table_schema, table_name`;

  const counts: TableRowCounts = {};
  for (const { table_schema, table_name } of tables) {
    const qualified = `${quoteIdentifier(table_schema)}.${quoteIdentifier(table_name)}`;
    const [row] = await sql.unsafe<{ count: string }[]>(
      `SELECT count(*)::bigint::text AS count FROM ${qualified}`,
    );
    counts[`${table_schema}.${table_name}`] = Number(row!.count);
  }
  return counts;
}

/** Compares source vs restored table row counts, returning any missing, extra, or differing tables. */
export function diffTableRowCounts(
  expected: TableRowCounts,
  actual: TableRowCounts,
): RowCountMismatch[] {
  const allTables = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  const mismatches: RowCountMismatch[] = [];
  for (const table of [...allTables].sort()) {
    const exp = Object.hasOwn(expected, table) ? expected[table]! : null;
    const act = Object.hasOwn(actual, table) ? actual[table]! : null;
    if (exp !== act) {
      mismatches.push({ table, expected: exp, actual: act });
    }
  }
  return mismatches;
}

export interface LocalPgToolsOptions {
  readonly sourceUrl: string;
  readonly scratchUrl?: string;
  readonly pgDumpBin?: string;
  readonly psqlBin?: string;
}

function parseTarget(connectionUrl: string): {
  host: string;
  rawHost: string;
  port: string;
  database: string;
  sslmode: string | null;
  sslrootcert: string | null;
  sslcert: string | null;
  sslkey: string | null;
  parsed: URL;
} {
  const parsed = new URL(connectionUrl);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!database) throw new Error('Postgres connection URL must include a database name');
  const rawHost = parsed.searchParams.get('host') || parsed.hostname;
  const port = parsed.searchParams.get('port') || parsed.port || '5432';
  return {
    host: rawHost.toLowerCase(),
    rawHost,
    port,
    database,
    sslmode: parsed.searchParams.get('sslmode'),
    sslrootcert: parsed.searchParams.get('sslrootcert'),
    sslcert: parsed.searchParams.get('sslcert'),
    sslkey: parsed.searchParams.get('sslkey'),
    parsed,
  };
}

export function pgEnvFromUrl(connectionUrl: string): NodeJS.ProcessEnv {
  const { rawHost, port, database, sslmode, sslrootcert, sslcert, sslkey, parsed } = parseTarget(connectionUrl);
  return {
    ...process.env,
    PGHOST: rawHost,
    PGPORT: port,
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: database,
    ...(sslmode ? { PGSSLMODE: sslmode } : {}),
    ...(sslrootcert ? { PGSSLROOTCERT: sslrootcert } : {}),
    ...(sslcert ? { PGSSLCERT: sslcert } : {}),
    ...(sslkey ? { PGSSLKEY: sslkey } : {}),
  };
}

/**
 * Runs local `pg_dump` and `psql` binaries using PG* environment variables so passwords never
 * appear on the command line or in process listings.
 */
export class LocalPgCommandRunner implements PgCommandRunner {
  readonly #pgDumpBin: string;
  readonly #psqlBin: string;

  constructor(private readonly options: LocalPgToolsOptions) {
    this.#pgDumpBin = options.pgDumpBin ?? 'pg_dump';
    this.#psqlBin = options.psqlBin ?? 'psql';
  }

  async dump(): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'nambox-pgdump-'));
    const dumpPath = join(dir, 'dump.sql');
    try {
      await execFileAsync(
        this.#pgDumpBin,
        ['--format=plain', '--no-owner', '--no-privileges', '--file', dumpPath],
        { env: pgEnvFromUrl(this.options.sourceUrl) },
      );
      return await readFile(dumpPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async restore(sqlDump: Buffer): Promise<void> {
    if (!this.options.scratchUrl) {
      throw new Error('scratchUrl is required for restore');
    }
    const src = parseTarget(this.options.sourceUrl);
    const dst = parseTarget(this.options.scratchUrl);
    if (dst.database === 'postgres') {
      throw new Error('refusing to restore backup into the system postgres database');
    }
    const normHost = (h: string) => {
      const lower = h.trim().toLowerCase();
      return (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]') ? 'loopback' : lower;
    };
    if (normHost(src.host) === normHost(dst.host) && src.port === dst.port && src.database === dst.database) {
      throw new Error('refusing to restore backup onto the live source database');
    }
    const dir = await mkdtemp(join(tmpdir(), 'nambox-pgrestore-'));
    const dumpPath = join(dir, 'restore.sql');
    try {
      await writeFile(dumpPath, sqlDump, { mode: 0o600 });
      await execFileAsync(
        this.#psqlBin,
        ['-v', 'ON_ERROR_STOP=1', '--quiet', '--file', dumpPath],
        { env: pgEnvFromUrl(this.options.scratchUrl) },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
