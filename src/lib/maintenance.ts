import 'server-only';
import{storageAdmin}from'./server';import{deleteAvatar}from'./cloudinary';
export async function allRows(query:(from:number,to:number)=>any){const rows:any[]=[];for(let n=0;n<100000;n+=1000){const r=await query(n,n+999);if(r.error)throw Error('Database read failed.');rows.push(...r.data);if(r.data.length<1000)return rows;}throw Error('Result is too large; contact the operator.');}
export function assetPaths(row:any):string[]{return [...new Set<string>([row.original_path,row.glb_path,row.thumbnail_path,...(row.source_files??[]).map((f:any)=>f.path)].filter((v):v is string=>typeof v==='string'))];}
export async function listStorage(prefix:string,limit=5000){const admin=storageAdmin(),files:string[]=[],folders=[prefix];while(folders.length&&files.length<limit){const folder=folders.shift()!;for(let offset=0;offset<100000;offset+=1000){const result=await admin.storage.from('models').list(folder,{limit:1000,offset,sortBy:{column:'name',order:'asc'}});if(result.error)throw Error('Storage listing failed.');for(const row of result.data){const name=`${folder}/${row.name}`;if(row.id)files.push(name);else folders.push(name);}if(result.data.length<1000||files.length>=limit)break;}}return files.slice(0,limit);}
export async function maintenanceRun({dryRun=false}: {dryRun?:boolean}={}){
 const admin=storageAdmin(),started=Date.now();const stats={queued:0,removedFiles:0,completedJobs:0,failedJobs:0,prunedNotifications:0,notificationPruneFailed:false,dryRun};
 // Finalized/live prefixes never become orphan candidates. Only expired request
 // manifests are swept; finalize rejects these before we touch their files.
 const expired=await admin.from('upload_reservations').select('id,user_id').eq('finalized',false).lt('created_at',new Date(Date.now()-48*3600000).toISOString()).limit(100);
 if(expired.error)throw Error('Cannot inspect expired reservations.');
 for(const r of expired.data){const files=await listStorage(`${r.user_id}/${r.id}`,100);if(!dryRun){if(files.length){const queued=await admin.from('maintenance_jobs').insert({kind:'storage',user_id:r.user_id,subject_id:r.id,paths:files});if(queued.error)throw Error('Could not queue orphan cleanup');}await admin.from('upload_reservations').update({finalized:true}).eq('id',r.id).eq('finalized',false);}stats.queued+=files.length;}
 const rows=await allRows((f,t)=>admin.from('models').select('original_path,glb_path,thumbnail_path,source_files').range(f,t));const versions=await allRows((f,t)=>admin.from('model_versions').select('original_path,glb_path,thumbnail_path,source_files').range(f,t));const protectedPaths=new Set([...rows,...versions].flatMap(assetPaths));
 const jobs=await admin.from('maintenance_jobs').select('*').eq('status','pending').order('created_at').limit(50);if(jobs.error)throw Error('Cannot load maintenance jobs.');
 for(const job of jobs.data){if(Date.now()-started>200000)break;if(dryRun){stats.removedFiles+=job.kind==='storage'?job.paths.filter((p:string)=>!protectedPaths.has(p)).length:0;continue;}
 const claim=await admin.from('maintenance_jobs').update({status:'running',attempts:job.attempts+1,updated_at:new Date().toISOString()}).eq('id',job.id).eq('status','pending').select('id').maybeSingle();if(!claim.data)continue;
 try{
 if(job.kind==='account'){
  const profile=await admin.from('profiles').select('deletion_requested_at,avatar_public_id').eq('id',job.user_id).maybeSingle();if(profile.error)throw Error('Cannot verify deletion request');if(profile.data&&!profile.data.deletion_requested_at)throw Error('Deletion was not requested');
  const paths=await listStorage(job.user_id,5000);for(let n=0;n<paths.length;n+=100){const r=await admin.storage.from('models').remove(paths.slice(n,n+100));if(r.error)throw Error('Storage cleanup failed');stats.removedFiles+=Math.min(100,paths.length-n);}
  if((await listStorage(job.user_id,1)).length)throw Error('More assets remain; continue next run');
  if(profile.data?.avatar_public_id)await deleteAvatar(profile.data.avatar_public_id,job.user_id);
  if(profile.data){const result=await admin.auth.admin.deleteUser(job.user_id);if(result.error)throw Error('Account deletion failed');}
 }else if(job.kind==='avatar'){for(const id of job.paths)await deleteAvatar(id,job.user_id);}
 else{const safe=job.paths.filter((p:unknown):p is string=>typeof p==='string'&&p.startsWith(job.user_id+'/')&&!protectedPaths.has(p));for(let n=0;n<safe.length;n+=100){const r=await admin.storage.from('models').remove(safe.slice(n,n+100));if(r.error)throw Error('Storage cleanup failed');stats.removedFiles+=Math.min(100,safe.length-n);}}
 await admin.from('maintenance_jobs').update({status:'done',updated_at:new Date().toISOString()}).eq('id',job.id);stats.completedJobs++;
 }catch{await admin.from('maintenance_jobs').update({status:'pending',updated_at:new Date().toISOString()}).eq('id',job.id);stats.failedJobs++;}
 }
 // Reclaim interrupted leases on the NEXT run, never concurrently with active jobs.
 if(!dryRun)await admin.from('maintenance_jobs').update({status:'pending'}).eq('status','running').lt('updated_at',new Date(Date.now()-3600000).toISOString());
 if(!dryRun){await admin.from('client_error_counts').delete().lt('day',new Date(Date.now()-30*86400000).toISOString().slice(0,10));await admin.from('maintenance_jobs').delete().eq('status','done').lt('updated_at',new Date(Date.now()-30*86400000).toISOString());}
 if(!dryRun){const prune=await admin.rpc('cadmium_prune_model_notifications');stats.notificationPruneFailed=Boolean(prune.error);if(!prune.error)stats.prunedNotifications=Number(prune.data);}
 return stats;
}
