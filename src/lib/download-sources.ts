import type { StoredSource } from './assembly-input';

// Fetch fresh, owner/visibility-authorized URLs; never store signed URLs in a
// manifest. File names are prefixed to preserve duplicates without overwriting.
export async function downloadSources(title: string, sources: (StoredSource & {url:string})[]) {
  const { zip, strToU8 } = await import('fflate');
  const files:Record<string,Uint8Array>={};
  const manifest=[];
  let total=0;
  for(let i=0;i<sources.length;i++){
    const source=sources[i];const r=await fetch(source.url);if(!r.ok)throw Error('A source download expired. Please try again.');
    const bytes=new Uint8Array(await r.arrayBuffer());total+=bytes.length;if(total>100*1024*1024)throw Error('Source archive exceeds the download limit.');
    const name=`${String(i+1).padStart(2,'0')}-${source.name.replace(/[^a-zA-Z0-9_. -]/g,'_')}`;
    files[name]=bytes;const {url,path,...metadata}=source;manifest.push({...metadata,archiveName:name});
  }
  files['assembly-manifest.json']=strToU8(JSON.stringify({version:1,units:'mm',rotationUnits:'degrees',coordinatePolicy:'Source coordinates preserved; per-source XYZ rotation then translation; shared recenter for display only',sources:manifest},null,2));
  const bytes=await new Promise<Uint8Array>((resolve,reject)=>zip(files,{level:0},(error,data)=>error?reject(error):resolve(data)));
  const url=URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>],{type:'application/zip'}));
  const a=document.createElement('a');a.href=url;a.download=`${title.replace(/[^a-zA-Z0-9_-]/g,'_')}-sources.zip`;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
}
