import {createClient} from '@supabase/supabase-js';
import {removeF3d} from '../src/lib/autodesk';
// Explicit operator task. Schedule hourly on a trusted runner once APS is live.
// node --conditions=react-server --env-file=.env.local --import tsx scripts/cleanup-f3d.ts --apply
async function main(){
  if(!process.argv.includes('--apply'))throw Error('Pass --apply.');
  const admin=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false}});
  const {data,error}=await admin.from('cad_conversion_jobs').select('*').lt('created_at',new Date(Date.now()-24*60*60*1000).toISOString()).limit(100);
  if(error)throw Error('Could not read expired conversion jobs.');
  let removed=0,failed=0;
  for(const job of data){
    try{
      if(job.aps_object_key)await removeF3d(job.aps_object_key,job.aps_urn);
      const paths=[job.source_path,job.derivative_path].filter((p):p is string=>typeof p==='string'&&p.startsWith(`${job.user_id}/${job.id}/`));
      const storage=await admin.storage.from('models').remove(paths);if(storage.error)throw Error('Storage cleanup failed');
      const result=await admin.from('cad_conversion_jobs').delete().eq('id',job.id);if(result.error)throw Error('Job cleanup failed');removed++;
    }catch{failed++;}
  }
  console.log(JSON.stringify({examined:data.length,removed,failed}));if(failed)process.exitCode=1;
}
main().catch(()=>{console.error('F3D expiry cleanup failed; no credentials or asset paths logged.');process.exitCode=1;});
