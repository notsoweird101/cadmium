import pg from 'pg';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Explicit exported configuration only: never load dotenv or a local env file.
const MIGRATIONS = ['006_product_workspace', '007_workspace_hardening', '008_view_privacy', '009_background_jobs'] as const;
const BASELINE = ['006', '007', '008'] as const;
const PROJECT_REF = /^[a-z0-9]{20}$/;
type Options = { mode: 'check' | 'apply' | 'help'; confirmProject?: string };
type Migration = { name: string; checksum: string; sql: string };
type LedgerRow = { name: string; checksum: string };
type InventoryRow = { inventory: string; count: string; fingerprint: string };

export class MigrationFailure extends Error {
  constructor(readonly code: string) {
    super('CADmium migration refused; consult the safe error code.');
  }
}

function requireCondition(condition: unknown, code: string): asserts condition {
  if (!condition) throw new MigrationFailure(code);
}

export function parseArguments(args: string[]): Options {
  if (args.length === 1 && args[0] === '--help') return { mode: 'help' };
  let mode: 'check' | 'apply' | undefined;
  let confirmProject: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--check' || argument === '--apply') {
      requireCondition(mode === undefined, 'INVALID_ARGUMENTS');
      mode = argument === '--apply' ? 'apply' : 'check';
    } else if (argument === '--confirm-project') {
      requireCondition(confirmProject === undefined, 'INVALID_ARGUMENTS');
      confirmProject = args[++index];
      requireCondition(typeof confirmProject === 'string' && PROJECT_REF.test(confirmProject), 'INVALID_ARGUMENTS');
    } else {
      throw new MigrationFailure('INVALID_ARGUMENTS');
    }
  }
  requireCondition(confirmProject === undefined || mode === 'apply', 'INVALID_ARGUMENTS');
  return { mode: mode ?? 'check', confirmProject };
}

function projectReference(raw: string): string {
  let origin: URL;
  try {
    origin = new URL(raw);
  } catch {
    throw new MigrationFailure('INVALID_PROJECT_ORIGIN');
  }
  const ref = origin.hostname.split('.')[0];
  requireCondition(raw === raw.trim() && !/[\x00-\x20\x7f]/.test(raw) && origin.protocol === 'https:' && PROJECT_REF.test(ref)
    && origin.hostname === `${ref}.supabase.co` && !origin.port && !origin.username && !origin.password
    && ['', '/'].includes(origin.pathname) && !origin.search && !origin.hash, 'INVALID_PROJECT_ORIGIN');
  return ref;
}

export function validateTarget(env: NodeJS.ProcessEnv, options: Options) {
  const configured = [env.SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_URL].filter((value): value is string => Boolean(value));
  requireCondition(configured.length > 0 && env.DATABASE_URL, 'MISSING_CONFIGURATION');
  const refs = configured.map(projectReference);
  const ref = refs[0];
  requireCondition(refs.every(value => value === ref), 'PROJECT_MISMATCH');
  if (options.confirmProject !== undefined) requireCondition(options.confirmProject === ref, 'PROJECT_MISMATCH');
  if (options.mode === 'apply') {
    requireCondition(env.CADMIUM_ALLOW_JOB_MIGRATION === 'yes' || options.confirmProject === ref, 'APPLY_NOT_CONFIRMED');
  }
  let database: URL;
  try {
    database = new URL(env.DATABASE_URL);
  } catch {
    throw new MigrationFailure('INVALID_DATABASE_TARGET');
  }
  // Only the project's direct TLS endpoint. No pooler, arbitrary host, or libpq overrides.
  requireCondition(env.DATABASE_URL === env.DATABASE_URL.trim() && !/[\x00-\x20\x7f]/.test(env.DATABASE_URL)
    && ['postgres:', 'postgresql:'].includes(database.protocol)
    && database.hostname === `db.${ref}.supabase.co` && ['', '5432'].includes(database.port)
    && database.pathname === '/postgres' && database.username === 'postgres' && database.password
    && !database.hash, 'INVALID_DATABASE_TARGET');
  const query = [...database.searchParams.entries()];
  requireCondition(query.length === 0 || (query.length === 1 && query[0][0] === 'sslmode'
    && ['require', 'verify-ca', 'verify-full'].includes(query[0][1])), 'INVALID_DATABASE_OPTIONS');
  let password: string;
  try {
    password = decodeURIComponent(database.password);
  } catch {
    throw new MigrationFailure('INVALID_DATABASE_TARGET');
  }
  requireCondition(password.length > 0 && !password.includes('\0'), 'INVALID_DATABASE_TARGET');
  const caFile = env.CADMIUM_DATABASE_CA_FILE || undefined;
  requireCondition(caFile === undefined || isAbsolute(caFile), 'INVALID_CA_PATH');
  return { ref, host: database.hostname, password, caFile };
}

export function checksum(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

export function stripTransaction(sql: string): string {
  const lines = sql.split(/\r?\n/);
  const statements = lines.flatMap((line, index) => line.trim() && !line.trim().startsWith('--') ? [index] : []);
  const first = statements[0];
  const last = statements.at(-1);
  requireCondition(first !== undefined && last !== undefined && first < last
    && /^begin;$/i.test(lines[first].trim()) && /^commit;$/i.test(lines[last].trim()), 'INVALID_TRANSACTION_WRAPPER');
  requireCondition(lines.filter(line => /^\s*(?:begin|commit)\s*;\s*$/i.test(line)).length === 2, 'INVALID_TRANSACTION_WRAPPER');
  // Remove ONLY the two standalone outer wrappers, never PL/pgSQL BEGIN/END blocks.
  return lines.filter((_, index) => index !== first && index !== last).join('\n');
}

export function checkLedger(migrations: Migration[], rows: LedgerRow[]): 'pending' | 'already_applied' {
  const ledger = new Map(rows.map(row => [row.name, row.checksum]));
  requireCondition(ledger.size === rows.length, 'INVALID_LEDGER');
  for (const name of BASELINE) {
    const expected = migrations.find(migration => migration.name === name);
    requireCondition(expected && ledger.has(name), 'BASELINE_MISSING');
    requireCondition(ledger.get(name) === expected.checksum, 'BASELINE_CHECKSUM_MISMATCH');
  }
  const job = migrations.find(migration => migration.name === '009');
  requireCondition(job, 'MIGRATION_SOURCE_MISSING');
  if (!ledger.has('009')) return 'pending';
  requireCondition(ledger.get('009') === job.checksum, 'JOB_CHECKSUM_MISMATCH');
  return 'already_applied';
}

async function inventory(client: pg.Client): Promise<InventoryRow[]> {
  // Counts plus identity fingerprints; no account records or object bytes leave SQL.
  const result = await client.query<InventoryRow>(`
    select 'accounts' as inventory, count(*)::text as count,
      md5(coalesce(string_agg(id::text, ',' order by id), '')) as fingerprint from auth.users
    union all select 'profiles', count(*)::text, md5(coalesce(string_agg(id::text, ',' order by id), '')) from public.profiles
    union all select 'models', count(*)::text, md5(coalesce(string_agg(id::text, ',' order by id), '')) from public.models
    union all select 'versions', count(*)::text, md5(coalesce(string_agg(id::text, ',' order by id), '')) from public.model_versions
    union all select 'objects', count(*)::text,
      md5(coalesce(string_agg(jsonb_build_array(id, bucket_id, name)::text, ',' order by id), '')) from storage.objects
    order by inventory`);
  return result.rows;
}

export async function migrate(client: pg.Client, migrations: Migration[], mode: 'check' | 'apply') {
  const job = migrations.find(migration => migration.name === '009');
  requireCondition(job, 'MIGRATION_SOURCE_MISSING');
  const body = stripTransaction(job.sql);
  await client.query(mode === 'apply' ? 'begin' : 'begin read only');
  try {
    // Same transaction-scoped mutex as the unchanged 006 runner, BEFORE ledger inspection.
    await client.query("select pg_advisory_xact_lock(hashtext('cadmium-migrations'))");
    const exists = await client.query("select to_regclass('public.cadmium_migrations') is not null as present");
    requireCondition(exists.rows[0]?.present === true, 'BASELINE_MISSING');
    const ledger = await client.query<LedgerRow>(
      'select name, checksum from public.cadmium_migrations where name = any($1::text[]) order by name',
      [[...BASELINE, '009']],
    );
    const status = checkLedger(migrations, ledger.rows);
    if (status === 'already_applied') {
      await client.query('rollback');
      return { status, changed: false, checksum: job.checksum };
    }
    if (mode === 'apply') {
      // Quiesce existing inventory writers so concurrent traffic cannot disguise count changes.
      await client.query('lock table auth.users, public.profiles, public.models, public.model_versions, storage.objects in share mode');
    }
    const before = await inventory(client);
    const counts = Object.fromEntries(before.map(row => [row.inventory, row.count]));
    if (mode === 'check') {
      await client.query('rollback');
      return { status: 'pending', changed: false, checksum: job.checksum, counts };
    }
    await client.query(body);
    const after = await inventory(client);
    requireCondition(JSON.stringify(before) === JSON.stringify(after), 'INVENTORY_CHANGED');
    await client.query('insert into public.cadmium_migrations(name, checksum) values ($1, $2)', ['009', job.checksum]);
    await client.query('commit');
    return { status: 'applied', changed: true, checksum: job.checksum, inventoryPreserved: true, counts };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  }
}

export function safeErrorCode(error: unknown): string {
  if (error instanceof MigrationFailure) return error.code;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const safe: Record<string, string> = {
    '28P01': 'DATABASE_AUTH_FAILED', '42501': 'DATABASE_PERMISSION_DENIED',
    '55P03': 'DATABASE_LOCK_TIMEOUT', '57014': 'DATABASE_TIMEOUT',
    ECONNREFUSED: 'DATABASE_UNREACHABLE', ETIMEDOUT: 'DATABASE_UNREACHABLE', ENOTFOUND: 'DATABASE_UNREACHABLE',
    ERR_TLS_CERT_ALTNAME_INVALID: 'TLS_VERIFICATION_FAILED', CERT_HAS_EXPIRED: 'TLS_VERIFICATION_FAILED',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS_VERIFICATION_FAILED', SELF_SIGNED_CERT_IN_CHAIN: 'TLS_VERIFICATION_FAILED',
    ENOENT: 'REQUIRED_FILE_MISSING',
  };
  return typeof code === 'string' && Object.hasOwn(safe, code) ? safe[code] : 'MIGRATION_FAILED';
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.mode === 'help') {
    console.log('Usage: node --import tsx scripts/migrate-009.ts [--check | --apply [--confirm-project <project-ref>]]');
    console.log('Default: read-only check. Apply also requires CADMIUM_ALLOW_JOB_MIGRATION=yes or matching --confirm-project.');
    console.log('Export DATABASE_URL and SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL); no env file is loaded.');
    return;
  }
  const target = validateTarget(process.env, options);
  const migrations = await Promise.all(MIGRATIONS.map(async name => {
    const sql = await readFile(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
    return { name: name.slice(0, 3), sql, checksum: checksum(sql) };
  }));
  stripTransaction(migrations[3].sql);
  const ca = await readFile(target.caFile ?? new URL('../supabase/certs/prod-ca-2021.crt', import.meta.url), 'utf8');
  const client = new pg.Client({
    host: target.host, port: 5432, database: 'postgres', user: 'postgres', password: target.password,
    ssl: { ca, rejectUnauthorized: true, servername: target.host },
    application_name: 'cadmium-migrate-009', connectionTimeoutMillis: 10000,
    statement_timeout: 30000, lock_timeout: 10000, query_timeout: 35000,
    options: `-c search_path=pg_catalog,public -c default_transaction_read_only=${options.mode === 'check' ? 'on' : 'off'}`,
  });
  // An idle connection error is also sanitized; never emit pg's raw error event.
  client.on('error', error => {
    console.error(JSON.stringify({ migration: '009', code: safeErrorCode(error) }));
    process.exitCode = 1;
  });
  try {
    await client.connect();
    const result = await migrate(client, migrations, options.mode);
    console.log(JSON.stringify({ migration: '009', mode: options.mode, tlsVerified: true, baselineMatched: BASELINE, ...result }));
  } finally {
    await client.end();
  }
}

// Importable pure guards support offline tests without opening a database connection.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(JSON.stringify({ migration: '009', code: safeErrorCode(error) }));
    process.exitCode = 1;
  });
}
