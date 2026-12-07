#!/usr/bin/env node
// CADmium local verification stack: real Supabase services on loopback only.
//
//   node scripts/local-stack.mjs up        generate secrets, start, migrate
//   node scripts/local-stack.mjs migrate   apply pending migrations only
//   node scripts/local-stack.mjs bootstrap-admin <uuid>  set the first verified local admin
//   node scripts/local-stack.mjs status    container health
//   node scripts/local-stack.mjs down      stop (keeps data)
//   node scripts/local-stack.mjs reset     stop and delete all local data
//
// Production is never touched: every connection targets 127.0.0.1 and the
// generated secrets are written to ignored, local-only environment files.
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stackDir = join(root, 'infra/local-supabase');
const envPath = join(stackDir, '.env');
const appEnvPath = join(root, '.env.e2e');
const project = 'cadmium-local';
const gateway = 'http://127.0.0.1:54321';
const siteUrl = 'http://localhost:5185';
// Ordered chain. 009 is intentionally absent: that number belongs to the
// unmerged FastAPI branch's background-jobs migration and must never collide.
export const migrations = [
  '001_cadmium', '002_access_hardening', '003_existing_profiles_and_grants',
  '004_assemblies_profiles_follows', '005_profile_media_activity', '006_product_workspace',
  '007_workspace_hardening', '008_view_privacy', '010_realtime_rbac_security', '011_model_notifications',
];

const b64url = value => Buffer.from(value).toString('base64url');
function signJwt(payload, secret) {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const signature = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${signature}`;
}
const secret = (bytes = 32) => randomBytes(bytes).toString('base64url');

function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

function ensureEnv() {
  if (existsSync(envPath)) return parseEnv(readFileSync(envPath, 'utf8'));
  const jwtSecret = secret(48);
  const issuedAt = Math.floor(Date.now() / 1000);
  const expires = issuedAt + 10 * 365 * 24 * 3600;
  const env = {
    POSTGRES_PASSWORD: secret(24),
    JWT_SECRET: jwtSecret,
    JWT_EXPIRY: '3600',
    SECRET_KEY_BASE: secret(48),
    REALTIME_RELEASE_COOKIE: randomBytes(28).toString('hex'),
    ANON_KEY: signJwt({ role: 'anon', iss: 'supabase', iat: issuedAt, exp: expires }, jwtSecret),
    SERVICE_ROLE_KEY: signJwt({ role: 'service_role', iss: 'supabase', iat: issuedAt, exp: expires }, jwtSecret),
    API_EXTERNAL_URL: gateway,
    SITE_URL: siteUrl,
    ADDITIONAL_REDIRECT_URLS: `${siteUrl}/**,http://127.0.0.1:5185/**,http://localhost:5175/**`,
    // Placeholder OAuth client: proves the provider redirect, cannot finish
    // Google consent. Production uses the real client in the hosted dashboard.
    GOOGLE_CLIENT_ID: 'cadmium-local.apps.googleusercontent.com',
    GOOGLE_SECRET: secret(18),
    // Application-layer keys for the Next.js server (never stored in the DB).
    CADMIUM_DATA_KEYS: `k1:${randomBytes(32).toString('base64')}`,
    CRON_SECRET: secret(32),
  };
  writeFileSync(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  console.log('Generated local secrets in infra/local-supabase/.env');
  return env;
}

function compose(args, { quiet = false } = {}) {
  const standalone = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status !== 0;
  const result = spawnSync(standalone ? 'docker-compose' : 'docker', [...(standalone ? [] : ['compose']), '-p', project, '-f', join(stackDir, 'docker-compose.yml'), '--env-file', envPath, ...args], {
    cwd: stackDir, encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit',
  });
  if (result.status !== 0) throw new Error(`docker-compose ${args.join(' ')} failed${quiet ? `: ${result.stderr}` : ''}`);
  return result.stdout ?? '';
}

export function appEnv(env = ensureEnv()) {
  return {
    NEXT_PUBLIC_SUPABASE_URL: gateway,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: env.ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: env.SERVICE_ROLE_KEY,
    NEXT_PUBLIC_SITE_URL: siteUrl,
    DATABASE_URL: `postgres://postgres:${env.POSTGRES_PASSWORD}@127.0.0.1:54322/postgres`,
    CADMIUM_DATA_KEYS: env.CADMIUM_DATA_KEYS,
    CRON_SECRET: env.CRON_SECRET,
    STORAGE_LIMIT_BYTES: '2147483648',
  };
}

async function sql(env, query, params = [], user = 'postgres') {
  const password = env.POSTGRES_PASSWORD;
  const client = new pg.Client({ host: '127.0.0.1', port: 54322, user, password, database: 'postgres', connectionTimeoutMillis: 3000 });
  await client.connect();
  try { return await client.query(query, params); } finally { await client.end(); }
}

async function waitFor(label, check, timeoutMs = 240000) {
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try { if (await check()) { console.log(`✓ ${label} (${((Date.now() - started) / 1000).toFixed(1)} s)`); return; } }
    catch (error) { lastError = error instanceof Error ? error.message : String(error); }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error(`Timed out waiting for ${label}. ${lastError}`);
}

async function waitForServices(env) {
  await waitFor('Postgres accepts connections', async () => (await sql(env, 'select 1 as ok')).rows[0].ok === 1);
  await waitFor('Auth schema migrated', async () => (await sql(env, "select to_regclass('auth.users') is not null as ok")).rows[0].ok);
  await waitFor('Storage schema migrated', async () => (await sql(env, "select to_regclass('storage.buckets') is not null and to_regclass('storage.objects') is not null as ok")).rows[0].ok);
  await waitFor('Realtime schema migrated', async () => (await sql(env, "select to_regclass('realtime.messages') is not null and to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null as ok")).rows[0].ok);
  await waitFor('Auth API healthy', async () => (await fetch(`${gateway}/auth/v1/health`)).ok);
  await waitFor('REST API healthy', async () => (await fetch(`${gateway}/rest/v1/`, { headers: { apikey: env.ANON_KEY } })).ok);
  await waitFor('Storage API healthy', async () => (await fetch(`${gateway}/storage/v1/status`)).ok);
  await waitFor('Realtime API healthy', async () => {
    const response = await fetch(`${gateway}/realtime/v1/api/broadcast`, {
      method: 'POST', headers: { apikey: env.SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: 'healthcheck', event: 'ping', payload: {}, private: false }] }),
    });
    return response.status === 202;
  });
}

export async function migrate(env = ensureEnv()) {
  // The local Postgres image gives postgres access to Auth, but not ownership
  // of Realtime's table. Only this disposable loopback stack is given the
  // owner role; on hosted Supabase use an authorized migration operator.
  compose(['exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
    'grant supabase_realtime_admin to postgres with inherit true; grant select on realtime.messages to authenticated'], { quiet: true });
  const client = new pg.Client({ host: '127.0.0.1', port: 54322, user: 'postgres', password: env.POSTGRES_PASSWORD, database: 'postgres' });
  await client.connect();
  try {
    await client.query(`create table if not exists public.cadmium_migrations(name text primary key, checksum text not null, applied_at timestamptz default now());
      alter table public.cadmium_migrations enable row level security;
      revoke all on public.cadmium_migrations from anon, authenticated;`);
    for (const name of migrations) {
      const text = readFileSync(join(root, 'supabase/migrations', `${name}.sql`), 'utf8');
      const checksum = createHash('sha256').update(text).digest('hex');
      const id = name.slice(0, 3);
      await client.query('begin');
      try {
        await client.query("select pg_advisory_xact_lock(hashtext('cadmium-migrations'))");
        const prior = await client.query('select checksum from public.cadmium_migrations where name = $1', [id]);
        if (prior.rows.length) {
          // The first hosted release only replaced two local-only baseline
          // DDL statements with a preflight. The six policy bodies are unchanged.
          const local010 = id === '010'
            && prior.rows[0].checksum === '1d888472ce3800e3ebd3ae836ebb04bd1ca5d71c7a59671db9f7ef7ffa278e32'
            && checksum === '79220807adbb72eec178f327a2c5f391f2f4468d96cdd79343ae25c169ab6ab2';
          if (local010) {
            const { rows } = await client.query(`select relrowsecurity and has_table_privilege('authenticated', oid, 'SELECT')
              and (select count(*) from pg_policies where schemaname = 'realtime' and tablename = 'messages'
                and policyname in ('cadmium_receive', 'cadmium_receive_scope', 'cadmium_anon_scope',
                  'cadmium_no_browser_insert', 'cadmium_no_browser_update', 'cadmium_no_browser_delete')) = 6 as ready
              from pg_class where oid = 'realtime.messages'::regclass`);
            if (!rows[0]?.ready) throw new Error('Local Realtime policy preflight failed.');
          } else if (prior.rows[0].checksum !== checksum) {
            throw new Error(`Migration ${name} changed after it was applied locally. Run "reset" to rebuild the local stack.`);
          }
          await client.query('rollback');
          continue;
        }
        await client.query(text.replace(/^\s*begin;\s*$/gim, '').replace(/^\s*commit;\s*$/gim, ''));
        await client.query('insert into public.cadmium_migrations(name, checksum) values ($1, $2)', [id, checksum]);
        await client.query('commit');
        console.log(`✓ applied ${name}`);
      } catch (error) {
        await client.query('rollback').catch(() => {});
        const detail = error && typeof error === 'object' ? ` [${error.code ?? ''}] ${error.message}${error.position ? ` @${error.position}` : ''}${error.where ? `\n${error.where}` : ''}` : '';
        throw new Error(`Migration ${name} failed:${detail}`);
      }
    }
  } finally { await client.end(); }
}

async function main() {
  const command = process.argv[2] ?? 'status';
  if (command === 'up') {
    const env = ensureEnv();
    compose(['up', '-d', '--remove-orphans']);
    await waitForServices(env);
    await migrate(env);
    writeFileSync(appEnvPath, Object.entries(appEnv(env)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
    console.log(`Local stack ready. Gateway ${gateway} · Mailpit http://127.0.0.1:54324 · app env written to .env.e2e`);
  } else if (command === 'migrate') {
    const env = ensureEnv();
    await migrate(env);
    writeFileSync(appEnvPath, Object.entries(appEnv(env)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  } else if (command === 'bootstrap-admin') {
    const id = process.argv[3];
    if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error('Supply the verified local Auth account UUID.');
    const migration = readFileSync(join(root, 'supabase/migrations/010_realtime_rbac_security.sql'), 'utf8');
    const at = migration.indexOf('\n-- begin;');
    if (at < 0) throw new Error('Could not find the bootstrap transaction in migration 010.');
    const bootstrap = migration.slice(at + 1).split('\n').filter(line => line.startsWith('-- ')).map(line => line.slice(3)).join('\n');
    await sql(ensureEnv(), bootstrap.replace('<VERIFIED_AUTH_USER_UUID>', id.toLowerCase()));
    console.log('First local administrator assigned. Open /admin in their MFA-verified session.');
  } else if (command === 'status') {
    compose(['ps']);
  } else if (command === 'down') {
    compose(['down']);
  } else if (command === 'reset') {
    compose(['down', '-v', '--remove-orphans']);
    console.log('Local CADmium stack and its volumes were removed. Secrets are kept in infra/local-supabase/.env.');
  } else if (command === 'sql') {
    const env = ensureEnv();
    const result = await sql(env, process.argv[3]);
    console.log(JSON.stringify(result.rows, null, 2));
  } else {
    throw new Error(`Unknown command "${command}".`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
