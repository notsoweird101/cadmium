import pg from 'pg';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
async function main(){
 if(!process.argv.includes('--apply'))throw Error('Use --apply for the additive activity/photo migration.');
 const db=new URL(process.env.DATABASE_URL!),ref=new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0];if(!db.hostname.includes(ref)&&!decodeURIComponent(db.username).endsWith('.'+ref))throw Error('Database project mismatch');db.searchParams.delete('sslmode');
 const c=new pg.Client({connectionString:db.toString(),ssl:{ca:await readFile('supabase/certs/prod-ca-2021.crt','utf8'),rejectUnauthorized:true},statement_timeout:30000});
 try{await c.connect();const snapshot=async()=>(await c.query(`select (select count(*) from auth.users)::int users,(select count(*) from public.models)::int models,(select count(*) from storage.objects where bucket_id='models')::int objects`)).rows[0];const before=await snapshot();await c.query(await readFile('supabase/migrations/005_profile_media_activity.sql','utf8'));const after=await snapshot();if(JSON.stringify(before)!==JSON.stringify(after))throw Error('Existing inventory changed during migration');await mkdir('artifacts/verification/account-media',{recursive:true});const result={migration:'005',tlsVerified:true,preserved:true,counts:after};await writeFile('artifacts/verification/account-media/migration.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));}finally{await c.end();}
}
main().catch(e=>{console.error('Migration failed; code: '+(e.code||'CHECK_REQUIRED'));process.exitCode=1;});
