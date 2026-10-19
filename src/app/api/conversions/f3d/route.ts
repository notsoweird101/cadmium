import { NextRequest,NextResponse } from 'next/server';
import { serverSupabase,storageAdmin } from '@/lib/server';
import { autodeskConfigured,beginF3d,pollF3d,removeF3d } from '@/lib/autodesk';
import { validateFile,extensionOf } from '@/lib/file-validation';
import { validateStoredFile } from '@/lib/stored-file-validation';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const maxDuration=300;
const headers={'Cache-Control':'private, no-store'};
export async function GET(){return NextResponse.json({available:autodeskConfigured(),provider:'Autodesk APS',message:autodeskConfigured()?'F3D files are sent to Autodesk for conversion.':'F3D cloud conversion needs the site owner to configure Autodesk APS credentials.'},{headers});}
export async function POST(request:NextRequest){
  try{
    const client=await serverSupabase(),user=(await client?.auth.getUser())?.data.user;
    if(!client||!user)return NextResponse.json({error:'Sign in required.'},{status:401,headers});
    if(!autodeskConfigured())return NextResponse.json({error:'F3D cloud conversion is not configured. The site owner must add Autodesk APS credentials.'},{status:503,headers});
    const body=await request.json(),admin=storageAdmin();
    if(body.action==='reserve'){
      if(body.consent!==true)throw new Error('Consent to send this file to Autodesk is required.');
      validateFile(body.filename,body.size);if(extensionOf(body.filename)!=='F3D')throw new Error('Expected an F3D archive.');
      const quota=await client.rpc('reserve_upload');if(quota.error)throw new Error(quota.error.message);
      const id=quota.data,path=`${user.id}/${id}/fusion-original.f3d`;
      const inserted=await admin.from('cad_conversion_jobs').insert({id,user_id:user.id,source_path:path,source_size:body.size});if(inserted.error)throw new Error('Could not create conversion job.');
      const signed=await admin.storage.from('models').createSignedUploadUrl(path);if(signed.error)throw new Error('Could not reserve conversion upload.');
      return NextResponse.json({id,path,token:signed.data.token},{headers});
    }
    if(!/^[a-f0-9-]{36}$/.test(body.id))throw new Error('Invalid conversion job.');
    const {data:job}=await admin.from('cad_conversion_jobs').select('*').eq('id',body.id).eq('user_id',user.id).maybeSingle();
    if(!job)return NextResponse.json({error:'Conversion not found.'},{status:404,headers});
    if(body.action==='cleanup'){
      let externalClean=true;
      if(job.aps_object_key)try{await removeF3d(job.aps_object_key,job.aps_urn);}catch{externalClean=false;}
      const removed=await admin.storage.from('models').remove([job.source_path,job.derivative_path].filter(Boolean));
      const cleaned=externalClean&&!removed.error;
      if(cleaned)await admin.from('cad_conversion_jobs').delete().eq('id',job.id);
      return NextResponse.json({cleaned},{headers});
    }
    if(Date.now()-Date.parse(job.created_at)>24*60*60*1000)throw new Error('Conversion expired; start a new upload.');
    if(body.action==='start'){
      const claim=await admin.from('cad_conversion_jobs').update({status:'starting',aps_object_key:`cadmium-${job.id}.f3d`}).eq('id',job.id).eq('status','uploaded').select('id').maybeSingle();
      if(!claim.data)throw new Error('Conversion was already started. Check its status instead.');
      try{
        await validateStoredFile(admin,job.source_path,'F3D',job.source_size);
        const source=await admin.storage.from('models').download(job.source_path);if(source.error)throw new Error('Could not read the uploaded Fusion archive.');
        const urn=await beginF3d(new Uint8Array(await source.data.arrayBuffer()),`cadmium-${job.id}.f3d`);
        await admin.from('cad_conversion_jobs').update({status:'translating',aps_urn:urn,updated_at:new Date().toISOString()}).eq('id',job.id);
        return NextResponse.json({status:'translating'},{headers});
      }catch(error){await admin.from('cad_conversion_jobs').update({status:'failed'}).eq('id',job.id);throw error;}
    }
    if(body.action!=='poll')throw new Error('Unknown conversion action.');
    if(job.status==='failed')throw new Error('Conversion failed. Remove the file or start a new conversion.');
    if(job.status==='starting')return NextResponse.json({status:'translating'},{headers});
    let derivativePath=job.derivative_path;
    if(job.status!=='ready'){
      if(!job.aps_urn)throw new Error('Start the conversion first.');
      if(Date.now()-Date.parse(job.updated_at)<4000)return NextResponse.json({status:'translating'},{headers});
      await admin.from('cad_conversion_jobs').update({updated_at:new Date().toISOString()}).eq('id',job.id);
      const result=await pollF3d(job.aps_urn);
      if(result.status!=='ready')return NextResponse.json({status:'translating'},{headers});
      derivativePath=`${user.id}/${job.id}/fusion-preview.step`;
      const upload=await admin.storage.from('models').upload(derivativePath,result.bytes!,{contentType:'application/step',upsert:true});if(upload.error)throw new Error('Could not cache translated geometry.');
      await admin.from('cad_conversion_jobs').update({status:'ready',derivative_path:derivativePath}).eq('id',job.id);
    }
    const signed=await admin.storage.from('models').createSignedUrl(derivativePath,300);if(signed.error)throw new Error('Could not access translated geometry.');
    return NextResponse.json({status:'ready',url:signed.data.signedUrl},{headers});
  }catch(error){return NextResponse.json({error:error instanceof Error?error.message:'Conversion unavailable.'},{status:400,headers});}
}
