import 'server-only';
const api = 'https://developer.api.autodesk.com';
export function autodeskConfigured() {
  return process.env.APS_F3D_ENABLED === 'true' && Boolean(process.env.APS_CLIENT_ID && process.env.APS_CLIENT_SECRET && process.env.APS_BUCKET_KEY);
}
async function token() {
  if (!autodeskConfigured()) throw new Error('F3D cloud conversion is not configured.');
  const r = await fetch(api + '/authentication/v2/token', { method:'POST', headers:{ Authorization:'Basic '+Buffer.from(`${process.env.APS_CLIENT_ID}:${process.env.APS_CLIENT_SECRET}`).toString('base64'), 'Content-Type':'application/x-www-form-urlencoded' }, body:new URLSearchParams({grant_type:'client_credentials',scope:'data:read data:write data:create bucket:read bucket:create'}), cache:'no-store', signal:AbortSignal.timeout(15000) });
  if(!r.ok)throw new Error('Autodesk authentication failed. Check the server APS configuration.');
  return (await r.json()).access_token as string;
}
async function aps(path: string, access: string, init: RequestInit = {}) {
  const r=await fetch(api+path,{...init,headers:{Authorization:'Bearer '+access,'Content-Type':'application/json',...init.headers},cache:'no-store',signal:AbortSignal.timeout(20000)});
  if(!r.ok)throw new Error(`Autodesk request failed (${r.status}).`);
  return r;
}
export function findStepDerivative(manifest: any): string | null {
  if(manifest?.role==='graphics' && typeof manifest.urn==='string' && /\.st(?:e)?p(?:$|\?)/i.test(manifest.urn))return manifest.urn;
  if(typeof manifest?.urn==='string' && manifest.mime==='application/step')return manifest.urn;
  for(const child of [...(manifest?.derivatives??[]),...(manifest?.children??[])]){const result=findStepDerivative(child);if(result)return result;}
  return null;
}
export async function beginF3d(bytes: Uint8Array, objectKey: string) {
  const access=await token(), bucket=process.env.APS_BUCKET_KEY!;
  if(!/^[a-z0-9_-]{3,128}$/.test(bucket))throw new Error('Invalid APS bucket configuration.');
  // Confirm the account's actual translator matrix, rather than promising an
  // output merely because an API accepts the word "step".
  const formats=await (await aps('/modelderivative/v2/designdata/formats',access)).json();
  const inputs=formats.formats?.step;
  if(!Array.isArray(inputs)||!inputs.some((v: string)=>v.toLowerCase()==='f3d'))throw new Error('This Autodesk translator does not offer F3D-to-STEP. No geometry was substituted.');
  const bucketResponse=await fetch(api+'/oss/v2/buckets',{method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json','x-ads-region':'US'},body:JSON.stringify({bucketKey:bucket,policyKey:'transient'}),signal:AbortSignal.timeout(15000)});
  if(!bucketResponse.ok&&bucketResponse.status!==409)throw new Error('Could not provision the Autodesk transient conversion bucket.');
  if(bucketResponse.status===409){
    const details=await(await aps(`/oss/v2/buckets/${bucket}/details`,access)).json();
    if(details.policyKey!=='transient')throw new Error('Use a dedicated transient APS bucket for conversion, not a persistent bucket.');
  }
  const objectPath=`/oss/v2/buckets/${bucket}/objects/${encodeURIComponent(objectKey)}`;
  const signed=await(await aps(objectPath+'/signeds3upload?parts=1',access)).json();
  const uploaded=await fetch(signed.urls[0],{method:'PUT',body:bytes as unknown as BodyInit,signal:AbortSignal.timeout(45000)});
  if(!uploaded.ok)throw new Error('Uploading to Autodesk failed.');
  const object=await(await aps(objectPath+'/signeds3upload',access,{method:'POST',body:JSON.stringify({uploadKey:signed.uploadKey})})).json();
  const urn=Buffer.from(object.objectId).toString('base64url');
  await aps('/modelderivative/v2/designdata/job',access,{method:'POST',body:JSON.stringify({input:{urn},output:{formats:[{type:'step',advanced:{applicationProtocol:'214'}}]}})});
  return urn;
}
export async function pollF3d(urn: string) {
  const access=await token();
  const manifest=await(await aps(`/modelderivative/v2/designdata/${urn}/manifest`,access)).json();
  if(manifest.status==='failed'||manifest.status==='timeout')throw new Error('Autodesk could not translate this Fusion archive. Export a self-contained F3D or STEP and retry.');
  if(manifest.status!=='success')return {status:'translating' as const};
  const derivative=findStepDerivative(manifest);
  if(!derivative)throw new Error('Autodesk returned no supported STEP geometry for this archive.');
  const signed=await(await aps(`/modelderivative/v2/designdata/${urn}/manifest/${encodeURIComponent(derivative)}/signedcookies`,access)).json();
  const cookie=Object.entries(signed.cookies??{}).map(([k,v])=>`${k}=${v}`).join('; ');
  const r=await fetch(signed.url,{headers:{Cookie:cookie},signal:AbortSignal.timeout(45000)});
  if(!r.ok||!r.body)throw new Error('Could not download the Autodesk translation.');
  const max=100*1024*1024, chunks:Uint8Array[]=[];let size=0;const reader=r.body.getReader();
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>max)throw new Error('The translated STEP exceeds the 100 MB limit.');chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
  const bytes=Buffer.concat(chunks);
  if(!bytes.subarray(0,100).toString().trimStart().startsWith('ISO-10303-21;'))throw new Error('Autodesk output is not a STEP document.');
  return {status:'ready' as const,bytes};
}
export async function removeF3d(objectKey: string, urn?: string) {
  const access=await token();
  for(const endpoint of [urn?`/modelderivative/v2/designdata/${urn}/manifest`:null,`/oss/v2/buckets/${process.env.APS_BUCKET_KEY}/objects/${encodeURIComponent(objectKey)}`]){
    if(!endpoint)continue;
    const r=await fetch(api+endpoint,{method:'DELETE',headers:{Authorization:'Bearer '+access},signal:AbortSignal.timeout(15000)});
    if(!r.ok&&r.status!==404)throw new Error('Autodesk cleanup requires a retry.');
  }
}
