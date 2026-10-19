'use client';
import { useEffect,useRef,useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { UploadCloud,ArrowUpRight,Layers3,LockKeyhole,X,Loader2,Plus } from 'lucide-react';
import { PlatformHeader } from './platform-header';
import { useApp } from './providers';
import { formats,formatBytes } from '@/lib/catalog';
import { validateFile,validateSignature,extensionOf } from '@/lib/file-validation';
import { validateSources,maxAssemblyFiles,type SourceInput } from '@/lib/assembly-input';
import { supabase,backendConfigured } from '@/lib/supabase';
import { createThumbnail } from '@/lib/thumbnail';
import { convertF3d } from '@/lib/f3d-client';
const AssemblyPreview=dynamic(()=>import('./assembly-preview'),{ssr:false});
type Item=SourceInput&{id:string;file:File};
type Converted={glb:ArrayBuffer;info:{triangles:number;parts:number;dimensions:number[]};thumbnail:Blob};
export default function Upload(){
  const {user,authReady,notify}=useApp(),router=useRouter();
  const [items,setItems]=useState<Item[]>([]),[dragging,setDragging]=useState(false),[busy,setBusy]=useState(false),[progress,setProgress]=useState(0),[stage,setStage]=useState(''),[error,setError]=useState('');
  const [converted,setConverted]=useState<Converted|null>(null),[preview,setPreview]=useState(''),[glbUrl,setGlbUrl]=useState('');
  const [title,setTitle]=useState(''),[description,setDescription]=useState(''),[tags,setTags]=useState(''),[visibility,setVisibility]=useState('private');
  const [aps,setAps]=useState(false),[consent,setConsent]=useState(false);
  const input=useRef<HTMLInputElement>(null),worker=useRef<Worker|null>(null),operation=useRef<AbortController|null>(null),run=useRef(0),publishLock=useRef(false);
  useEffect(()=>{fetch('/api/conversions/f3d').then(r=>r.json()).then(d=>setAps(d.available)).catch(()=>{});return()=>{run.current++;operation.current?.abort();worker.current?.terminate();};},[]);
  useEffect(()=>{if(!converted){setPreview('');setGlbUrl('');return;}const thumb=URL.createObjectURL(converted.thumbnail),model=URL.createObjectURL(new Blob([converted.glb],{type:'model/gltf-binary'}));setPreview(thumb);setGlbUrl(model);return()=>{URL.revokeObjectURL(thumb);URL.revokeObjectURL(model);};},[converted]);
  const native=items.some(i=>extensionOf(i.name)==='F3D');
  function invalidate(){setConverted(null);setProgress(0);setStage('');setError('');}
  async function choose(files:File[]){
    if(!files.length||busy)return;
    if(!user){router.push('/sign-in?next=/upload');return;}
    try{
      const added:Item[]=[];
      for(const file of files){validateFile(file.name,file.size);validateSignature(extensionOf(file.name),new Uint8Array(await file.slice(0,65536).arrayBuffer()),file.size);added.push({id:crypto.randomUUID(),file,name:file.name,size:file.size,unit:['GLB','GLTF'].includes(extensionOf(file.name))?'m':'mm',translation:[0,0,0],rotation:[0,0,0]});}
      const next=[...items,...added];validateSources(next);setItems(next);if(!title)setTitle(next.length>1?'New assembly':files[0].name.replace(/\.[^.]+$/,'').replace(/[_-]/g,' '));invalidate();
    }catch(e){setError((e as Error).message);}finally{if(input.current)input.current.value='';}
  }
  function edit(id:string,patch:Partial<Item>){setItems(old=>old.map(item=>item.id===id?{...item,...patch}:item));invalidate();}
  function cancel(){run.current++;operation.current?.abort();worker.current?.terminate();worker.current=null;setBusy(false);setStage('Preparation cancelled.');}
  async function prepare(){
    if(!items.length||busy)return;
    setBusy(true);setError('');setProgress(0);setStage('Reading source files');
    const current=++run.current,abort=new AbortController();operation.current=abort;
    try{
      validateSources(items);const files:(SourceInput & {buffer:ArrayBuffer})[]=[];
      for(const item of items){
        let buffer=await item.file.arrayBuffer(),name=item.name;
        if(extensionOf(name)==='F3D'){
          if(!aps||!consent)throw Error('Enable consent and configure Autodesk conversion before preparing F3D files.');
          buffer=await convertF3d(item.file,consent,abort.signal,message=>{if(current===run.current)setStage(message);});name=name.replace(/\.f3d$/i,'.step');
        }
        abort.signal.throwIfAborted();files.push({...validateSources([item])[0],name,size:buffer.byteLength,buffer});
      }
      setStage('Combining source geometry');
      const convertedData=await new Promise<{glb:ArrayBuffer;info:Converted['info']}>((resolve,reject)=>{
        const task=new Worker(new URL('../workers/conversion.worker.ts',import.meta.url));worker.current=task;
        const timer=setTimeout(()=>{task.terminate();reject(Error('Preparation timed out. Try fewer components or a coarser export.'));},Math.min(15*60*1000,180000+items.length*15000));
        task.onerror=()=>{clearTimeout(timer);task.terminate();reject(Error('The conversion worker could not start.'));};
        task.onmessage=({data})=>{
          if(current!==run.current)return;
          if(data.type==='progress'){setProgress(data.progress);setStage(data.stage);}
          if(data.type==='error'||data.type==='complete'){clearTimeout(timer);task.terminate();data.type==='error'?reject(Error(data.message)):resolve(data);}
        };
        abort.signal.addEventListener('abort',()=>{clearTimeout(timer);task.terminate();reject(new DOMException('Cancelled','AbortError'));},{once:true});
        task.postMessage({files},files.map(f=>f.buffer));
      });
      setStage('Rendering the assembly preview');const thumbnail=await createThumbnail(convertedData.glb);
      if(current!==run.current)return;setConverted({...convertedData,thumbnail});setProgress(100);setStage('Combined assembly ready');
    }catch(e){if(current===run.current)setError((e as Error).name==='AbortError'?'Preparation cancelled.':(e as Error).message);}finally{if(current===run.current)setBusy(false);}
  }
  async function publish(e:React.FormEvent){
    e.preventDefault();if(!converted||!user||publishLock.current)return;publishLock.current=true;setBusy(true);setError('');setStage('Securing your assembly upload');
    try{
      const files=validateSources(items);
      const reserve=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'reserve',files})});const reservation=await reserve.json();if(!reserve.ok)throw Error(reservation.error);
      const blobs:Record<string,Blob>={glb:new Blob([converted.glb],{type:'model/gltf-binary'}),thumbnail:converted.thumbnail};items.forEach((item,i)=>{blobs[`source_${i}`]=item.file;});
      let count=0;for(const [kind,upload] of Object.entries(reservation.uploads) as [string,{path:string;token:string}][]){setStage(`Uploading ${kind.startsWith('source_')?items[Number(kind.slice(7))].name:kind}`);const result=await supabase()!.storage.from('models').uploadToSignedUrl(upload.path,upload.token,blobs[kind]);if(result.error)throw Error(result.error.message);setProgress(++count/Object.keys(blobs).length*90);}
      setStage('Validating all source files');const response=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'finalize',id:reservation.id,title,description,tags:tags.split(',').map(t=>t.trim()).filter(Boolean),visibility,tri_count:converted.info.triangles,part_count:converted.info.parts,bbox:converted.info.dimensions})});const result=await response.json();if(!response.ok)throw Error(result.error);
      notify('Your assembly and all original files are saved.');router.push(`/model/${result.id}`);
    }catch(e){setError((e as Error).message);}finally{publishLock.current=false;setBusy(false);}
  }
  return <><PlatformHeader/><main className="upload-page page-enter"><div className="page-heading"><span className="eyebrow">FROM PARTS TO A WHOLE</span><h1>Give your idea a space.</h1><p>One file or many. Combine your components into one assembly.<br/>Originals stay intact and private by default.</p></div>
    {authReady&&!user&&<div className="service-notice"><Link className="accent-text" href="/sign-in?next=/upload">Sign in to upload →</Link>{!backendConfigured&&' Cloud uploads need a Supabase connection.'}</div>}
    <div className="upload-layout"><div><input ref={input} className="sr-only" type="file" multiple accept={formats.map(f=>'.'+f.toLowerCase()).join(',')} aria-label="Choose model files" onChange={e=>choose(Array.from(e.target.files??[]))}/>
    {!items.length?<div className={`dropzone ${dragging?'dragging':''}`} onDragOver={e=>{e.preventDefault();setDragging(true);}} onDragLeave={()=>setDragging(false)} onDrop={e=>{e.preventDefault();setDragging(false);choose(Array.from(e.dataTransfer.files));}}><UploadCloud size={42}/><h2>Bring the whole assembly.</h2><p>Drop one or several model files here.</p><button className="button secondary" onClick={()=>user?input.current?.click():router.push('/sign-in?next=/upload')}>Choose a file <ArrowUpRight size={15}/></button><span className="mono">UP TO {maxAssemblyFiles} FILES · 100 MB TOTAL</span></div>:<>
    <div className="assembly-files">{items.map((item,index)=><section className="assembly-file" key={item.id}><header><div>{index+1}. {item.name}<br/><small>{formatBytes(item.size)}</small></div><button aria-label={`Remove ${item.name}`} disabled={busy} onClick={()=>{setItems(old=>old.filter(i=>i.id!==item.id));invalidate();}}><X size={16}/></button></header><label className="source-unit">Source units<select aria-label={`Units for ${item.name}`} value={item.unit} disabled={busy||['STEP','STP','IGES','IGS','F3D'].includes(extensionOf(item.name))} onChange={e=>edit(item.id,{unit:e.target.value as Item['unit']})}><option value="mm">Millimeters</option><option value="m">Meters</option><option value="in">Inches</option></select></label><details><summary>Placement: translation (mm) and rotation (degrees)</summary><div className="placement-fields">{(['translation','rotation'] as const).flatMap(field=>['X','Y','Z'].map((axis,n)=><label key={field+axis}>{field==='translation'?'Move':'Rotate'} {axis}<input type="number" step="any" aria-label={`${field} ${axis} for ${item.name}`} value={item[field][n]} disabled={busy} onChange={e=>{const value=Number(e.target.value);const vector=[...item[field]] as [number,number,number];vector[n]=Number.isFinite(value)?value:0;edit(item.id,{[field]:vector});}}/></label>))}</div></details></section>)}</div>
    <div className="assembly-actions"><button className="button secondary" disabled={busy||items.length>=maxAssemblyFiles} onClick={()=>input.current?.click()}><Plus size={15}/> Add files</button><span className="assembly-help">{items.length} files · {formatBytes(items.reduce((n,i)=>n+i.size,0))} total</span></div><p className="assembly-help">Original positions are preserved. Files exported around separate origins may overlap—adjust placement above and prepare again. Files are grouped, not automatically mated.</p>
    {native&&<div className="f3d-notice"><strong>Native Fusion archive conversion</strong><p>{aps?'F3D archives are sent to Autodesk APS. Geometry is translated to STEP, then combined locally. Fusion history/constraints are retained only in the original archive.':'Autodesk cloud conversion is not configured yet. The site owner must add APS credentials; no fake preview or local F3D parsing is used.'}</p><label><input type="checkbox" checked={consent} disabled={busy||!aps} onChange={e=>setConsent(e.target.checked)}/>I authorize sending these F3D files to Autodesk for processing.</label></div>}
    {!converted&&!busy&&<button className="button primary" disabled={native&&(!aps||!consent)} onClick={prepare}>Prepare the model <Layers3 size={16}/></button>}
    {converted&&<>{glbUrl&&<AssemblyPreview url={glbUrl}/>}<p className="assembly-help">{converted.info.parts} parts · {converted.info.dimensions.map(n=>n.toFixed(1)).join(' × ')} mm. Orbit the preview to check alignment before saving.</p><form className="upload-form" onSubmit={publish}><img className="thumbnail-result" src={preview} alt="Generated assembly thumbnail"/><label>Model title<input value={title} onChange={e=>setTitle(e.target.value)} required maxLength={140}/></label><label>The story behind it<textarea value={description} onChange={e=>setDescription(e.target.value)} maxLength={5000}/></label><label>Tags<input value={tags} onChange={e=>setTags(e.target.value)} placeholder="Gears, Motion, Prototype"/></label><label>Who can see it?<select value={visibility} onChange={e=>setVisibility(e.target.value)}><option value="private">Private — only you</option><option value="unlisted">Unlisted — anyone with the link</option><option value="public">Public — share with everyone</option></select></label><button className="button primary" disabled={busy}>{busy?'Uploading…':'Save your model'} <ArrowUpRight size={16}/></button></form></>}
    </>}
    {busy&&<div className="conversion-status" role="status"><div><Loader2 size={16}/>{stage}</div><div className="progress-track"><div style={{width:`${progress}%`}}/></div>{!publishLock.current&&<button className="text-button" onClick={cancel}>Cancel preparation</button>}</div>}{error&&<div className="form-error" role="alert" style={{marginTop:20}}>{error}</div>}<div className="format-badges">{['STEP','IGES','BREP','STL','OBJ','PLY','3MF','FBX','glTF','GLB',aps?'F3D · Autodesk':'F3D · setup required'].map(f=><span key={f}>{f}</span>)}</div></div>
    <aside className="upload-notes"><h3>One assembly. Every original.</h3><div className="upload-note"><LockKeyhole/><div><h4>Private comes first.</h4><p>All source files share the model’s visibility. Download originals together as a ZIP, including the placement manifest.</p></div></div><div className="upload-note"><Layers3/><div><h4>Keep the original coordinates.</h4><p>STEP assemblies preserve their structure. Multiple files keep their relative positions; use per-file offsets for separate part exports. Preparation centers the entire assembly once.</p></div></div><p className="assembly-help">Standard formats convert locally. F3D requires the separately configured Autodesk cloud service and explicit consent.</p></aside></div></main></>;
}
