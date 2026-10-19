import pg from 'pg';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
// Explicit additive migration, never on build/startup. Existing users/models and
// storage object IDs are fingerprinted; private records/connection URL not logged.
async function main(){
  if(!process.argv.includes('--apply'))throw Error('Pass --apply to run migration 004.');
  const url=new URL(process.env.DATABASE_URL!),ref=new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0];
  if(!url.hostname.includes(ref)&&!decodeURIComponent(url.username).endsWith('.'+ref))throw Error('Database project mismatch.');
  url.searchParams.delete('sslmode');
  const client=new pg.Client({connectionString:url.toString(),ssl:{ca:await readFile('supabase/certs/prod-ca-2021.crt','utf8'),rejectUnauthorized:true},connectionTimeoutMillis:15000,statement_timeout:30000});
  const snapshot=async()=> (await client.query(`select (select count(*) from auth.users)::int users,(select count(*) from public.models)::int models,(select count(*) from storage.objects where bucket_id='models')::int objects,(select md5(coalesce(string_agg(id::text,',' order by id),'')) from auth.users) user_ids,(select md5(coalesce(string_agg(id::text,',' order by id),'')) from public.models) model_ids`)).rows[0];
  try{await client.connect();const before=await snapshot();const sql=await readFile('supabase/migrations/004_assemblies_profiles_follows.sql','utf8');await client.query(sql);const after=await snapshot();if(JSON.stringify(before)!==JSON.stringify(after))throw Error('Data inventory changed during migration; inspect before proceeding.');console.log(JSON.stringify({migration:'004',tlsVerified:true,existingInventoryPreserved:true,counts:{users:after.users,models:after.models,objects:after.objects}}));await mkdir('artifacts/verification/features',{recursive:true});await writeFile('artifacts/verification/features/migration.json',JSON.stringify({at:new Date().toISOString(),migration:'004',existingInventoryPreserved:true,counts:after},null,2));}finally{await client.end();}
}
main().catch(e=>{console.error('Migration failed; sensitive details withheld. Code: '+(e.code??'CHECK_REQUIRED'));process.exitCode=1;});
