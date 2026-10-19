import { supabase } from './supabase';

export async function convertF3d(file: File, consent: boolean, signal: AbortSignal, onStage: (message:string)=>void): Promise<ArrayBuffer> {
  let id:string|undefined;
  const request=async (body:object)=>{const r=await fetch('/api/conversions/f3d',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal});const data=await r.json();if(!r.ok)throw Error(data.error);return data;};
  try{
    onStage(`Sending ${file.name} to Autodesk`);
    const reserve=await request({action:'reserve',filename:file.name,size:file.size,consent});id=reserve.id;
    const uploaded=await supabase()!.storage.from('models').uploadToSignedUrl(reserve.path,reserve.token,file,{contentType:'application/octet-stream'});
    if(uploaded.error)throw Error(uploaded.error.message);
    signal.throwIfAborted();await request({action:'start',id});
    const start=Date.now();
    while(Date.now()-start<15*60*1000){
      signal.throwIfAborted();onStage(`Autodesk is translating ${file.name}…`);
      await new Promise<void>((resolve,reject)=>{const abort=()=>{clearTimeout(timer);reject(new DOMException('Cancelled','AbortError'));};const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},5000);signal.addEventListener('abort',abort,{once:true});});
      const result=await request({action:'poll',id});
      if(result.status==='ready'){
        const r=await fetch(result.url,{signal});if(!r.ok)throw Error('Could not download translated STEP.');
        return await r.arrayBuffer();
      }
    }
    throw Error('Autodesk conversion timed out after 15 minutes. Try a STEP export.');
  }finally{
    if(id)await fetch('/api/conversions/f3d',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'cleanup',id}),keepalive:true}).catch(()=>{});
  }
}
