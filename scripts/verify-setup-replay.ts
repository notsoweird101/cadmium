import pg from 'pg';
import { readFile, mkdir, writeFile } from 'node:fs/promises';

// Explicit, transactional replay of the rerunnable setup. Tests two executions
// before one commit; aborts if existing app records or storage objects change.
// Logs counts/booleans only, never connection strings, credentials or user data.
async function main() {
  if (!process.argv.includes('--apply')) throw new Error('Use --apply to authorize replaying CADmium setup.');
  const raw = process.env.DATABASE_URL, api = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!raw || !api) throw new Error('Required environment configuration is missing.');
  const connection = new URL(raw), project = new URL(api).hostname.split('.')[0];
  if (!(connection.hostname.includes(project) || decodeURIComponent(connection.username).endsWith(`.${project}`))) throw new Error('Database and API project identifiers do not match.');
  for (const option of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert']) connection.searchParams.delete(option);
  const ca = await readFile(new URL('../supabase/certs/prod-ca-2021.crt', import.meta.url), 'utf8');
  const sql = await readFile(new URL('../supabase/setup.sql', import.meta.url), 'utf8');
  if (!/\bbegin;/.test(sql) || !/commit;\s*$/.test(sql)) throw new Error('Unexpected setup transaction boundaries.');
  const body = sql.replace(/\bbegin;/, '').replace(/commit;\s*$/, '');
  const client = new pg.Client({ connectionString: connection.toString(), ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 15000, statement_timeout: 30000 });
  const tables = ['public.profiles', 'public.models', 'public.saved_models', 'public.annotations', 'public.upload_reservations', 'storage.objects'];
  const snapshot = async () => {
    const result: Record<string, { count: number; digest: string }> = {};
    for (const table of tables) {
      const response = await client.query(`select count(*)::int as count, md5(coalesce(string_agg(to_jsonb(t)::text, E'\n' order by to_jsonb(t)::text),'')) as digest from ${table} t`);
      result[table] = response.rows[0];
    }
    const accounts = await client.query("select count(*)::int as count, md5(coalesce(string_agg(id::text, ',' order by id),'')) as digest from auth.users");
    result['auth.users'] = accounts.rows[0];
    return result;
  };
  let committed = false;
  try {
    await client.connect();
    await client.query('begin');
    await client.query("set local lock_timeout = '5s'");
    const before = await snapshot();
    await client.query(body);
    await client.query(body);
    const after = await snapshot();
    const preservation = tables.concat('auth.users').map(table => ({ table, countBefore: before[table].count, countAfter: after[table].count, unchanged: before[table].digest === after[table].digest }));
    if (preservation.some(item => !item.unchanged)) throw new Error('Existing records changed during verification; rolling back.');
    const rls = await client.query("select relname, relrowsecurity from pg_class join pg_namespace n on n.oid=relnamespace where n.nspname='public' and relname=any($1::text[]) order by relname", [tables.filter(t => t.startsWith('public.')).map(t => t.split('.')[1])]);
    const bucket = await client.query("select public, file_size_limit from storage.buckets where id='models'");
    const legacy = await client.query("select count(*)::int as count from pg_policies where schemaname='public' and tablename='models' and policyname='Visible models'");
    const triggers = await client.query("select count(*)::int as count from pg_trigger where tgrelid='auth.users'::regclass and tgname='auth_profile' and not tgisinternal");
    if (rls.rows.length !== 5 || rls.rows.some(r => !r.relrowsecurity) || bucket.rows[0]?.public !== false || legacy.rows[0].count !== 0 || triggers.rows[0].count !== 1) throw new Error('Security checks failed; rolling back.');
    await client.query('commit'); committed = true;
    const report = { checkedAt: new Date().toISOString(), tlsVerified: true, replayCount: 2, committed, preservation, allAppTablesRlsEnabled: true, privateBucket: true, bucketMaxBytes: bucket.rows[0].file_size_limit, legacyBroadVisibilityPolicyAbsent: true, profileTriggerCount: 1 };
    await mkdir('artifacts/verification', { recursive: true });
    await writeFile('artifacts/verification/setup-replay.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (!committed) await client.query('rollback').catch(() => {});
    await client.end();
  }
}
main().catch(error => {
  console.error(`Setup replay did not complete (${typeof error?.code === 'string' ? error.code : 'VERIFICATION_FAILED'}). Uncommitted changes were rolled back; credentials were not logged.`);
  process.exitCode = 1;
});
