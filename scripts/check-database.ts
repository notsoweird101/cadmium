import pg from 'pg';
import { readFile } from 'node:fs/promises';

// Read-only preflight for the CADmium-specific DATABASE_URL supplied locally.
// Never print connection strings, passwords, API keys or user records.
async function main() {
  const raw = process.env.DATABASE_URL;
  const api = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!raw || !api) throw new Error('DATABASE_URL and NEXT_PUBLIC_SUPABASE_URL are required.');
  const database = new URL(raw), project = new URL(api).hostname.split('.')[0];
  if (!(database.hostname.includes(project) || decodeURIComponent(database.username).endsWith(`.${project}`))) {
    throw new Error('Database and API project identifiers do not match. No database query was made.');
  }
  // Keep certificate verification enabled; URL sslmode must not override it.
  database.searchParams.delete('sslmode');
  // Public Supabase CA fetched over HTTPS from the vendor's downloads bucket.
  const ca = await readFile(new URL('../supabase/certs/prod-ca-2021.crt', import.meta.url), 'utf8');
  const client = new pg.Client({ connectionString: database.toString(), ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 15000, statement_timeout: 15000 });
  try {
    await client.connect();
    await client.query('begin read only');
    const tables = await client.query(`select c.relname as table_name, c.relrowsecurity as rls_enabled
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname=any($1::text[]) order by c.relname`,
    [['profiles', 'models', 'saved_models', 'annotations', 'upload_reservations']]);
    const policies = await client.query(`select tablename, policyname, cmd, qual, with_check from pg_policies
      where schemaname='public' and tablename=any($1::text[]) or schemaname='storage' and tablename='objects'
      order by tablename, policyname`, [['profiles', 'models', 'saved_models', 'annotations', 'upload_reservations']]);
    const functions = await client.query(`select p.proname, p.prosecdef as security_definer, p.proconfig as config,
      pg_get_functiondef(p.oid) as definition from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname=any($1::text[]) order by p.proname`, [['new_profile', 'reserve_upload', 'get_visible_model']]);
    const triggers = await client.query(`select tgname, tgenabled from pg_trigger where tgrelid='auth.users'::regclass and not tgisinternal`);
    const grants = await client.query(`select grantee, table_name, column_name, privilege_type from information_schema.column_privileges
      where table_schema='public' and table_name='models' and grantee in ('anon','authenticated') and privilege_type in ('UPDATE','INSERT') order by grantee,column_name`);
    const counts = await client.query(`select (select count(*) from public.profiles)::int as profiles,
      (select count(*) from public.models)::int as models,
      (select count(*) from auth.users u left join public.profiles p on u.id=p.id where p.id is null)::int as missing_profiles`);
    const bucket = await client.query(`select id, public, file_size_limit from storage.buckets where id='models'`);
    await client.query('rollback');
    console.log(JSON.stringify({ readOnly: true, tlsVerified: true, tables: tables.rows, policies: policies.rows, functions: functions.rows, triggers: triggers.rows, modelWriteGrants: grants.rows, counts: counts.rows[0], bucket: bucket.rows }, null, 2));
    if (tables.rows.length !== 5 || tables.rows.some(t => !t.rls_enabled) || functions.rows.length !== 3 || bucket.rows[0]?.public !== false || counts.rows[0]?.missing_profiles !== 0) {
      throw new Error('Database preflight did not pass; review the reported schema checks.');
    }
  } finally {
    await client.end();
  }
}
main().catch(error => {
  const code = typeof error?.code === 'string' ? error.code : 'PREFLIGHT_FAILED';
  // pg error messages can include connection/user details; only output the code.
  console.error(`CADmium database preflight failed (${code}). Credentials were not logged.`);
  process.exitCode = 1;
});
