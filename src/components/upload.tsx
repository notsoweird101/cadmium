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
import { BackgroundUpload } from './background-upload';
import { useJobs } from './job-provider';
import { signedUploadEndpoint, supportsBackground } from '@/lib/jobs';
const AssemblyPreview=dynamic(()=>import('./assembly-preview'),{ssr:false});
const PlacementEditor=dynamic(()=>import('./placement-editor'),{ssr:false});
type Item=SourceInput&{id:string;file:File};
type Converted={glb:ArrayBuffer;info:{triangles:number;parts:number;dimensions:number[]};thumbnail:Blob;sourceCenter:number[]};
export default function Upload(){
  const {user,authReady,notify}=useApp(),router=useRouter();
  const [items,setItems]=useState<Item[]>([]),[dragging,setDragging]=useState(false),[busy,setBusy]=useState(false),[progress,setProgress]=useState(0),[stage,setStage]=useState(''),[error,setError]=useState('');
  const [converted,setConverted]=useState<Converted|null>(null),[preview,setPreview]=useState(''),[glbUrl,setGlbUrl]=useState('');
  const [title,setTitle]=useState(''),[description,setDescription]=useState(''),[tags,setTags]=useState(''),[visibility,setVisibility]=useState('private');
  const [basis,setBasis]=useState<SourceInput[]>([]),[dirty,setDirty]=useState(false),[past,setPast]=useState<Item[][]>([]),[future,setFuture]=useState<Item[][]>([]);
  const [revisionOf,setRevisionOf]=useState(''),[revisionLabel,setRevisionLabel]=useState(''),[revisionNotes,setRevisionNotes]=useState('');
  const {capability,enabled,checking,note}=useJobs();
  const [localMode,setLocalMode]=useState(false);
  let storageReady=false;try{signedUploadEndpoint(process.env.NEXT_PUBLIC_SUPABASE_URL);storageReady=true;}catch{}
  const background=Boolean(user&&storageReady&&supportsBackground(items,capability)&&!localMode&&!converted);
  const uploadNote=localMode?'Local preparation selected for these files.':checking||!enabled?note:!storageReady?'Resumable storage is unavailable. Prepare locally instead.':items.length&&!supportsBackground(items,capability)?'Background processing supports STEP/STP originals only. These files will use local preparation.':'STEP/STP originals can process in the background. Other supported formats still prepare locally.';
  useEffect(()=>{const id=new URLSearchParams(location.search).get('revisionOf');if(id){setRevisionOf(id);fetch(`/api/models/${id}`).then(r=>r.json()).then(d=>{if(d.record){setTitle(d.record.title);setVisibility(d.record.visibility);setRevisionLabel(`Revision ${d.record.version_number+1}`);}});}},[]);
  const input=useRef<HTMLInputElement>(null),worker=useRef<Worker|null>(null),operation=useRef<AbortController|null>(null),run=useRef(0),publishLock=useRef(false);
  useEffect(()=>()=>{run.current++;operation.current?.abort();worker.current?.terminate();},[]);
  useEffect(()=>{if(!converted){setPreview('');setGlbUrl('');return;}const thumb=URL.createObjectURL(converted.thumbnail),model=URL.createObjectURL(new Blob([converted.glb],{type:'model/gltf-binary'}));setPreview(thumb);setGlbUrl(model);return()=>{URL.revokeObjectURL(thumb);URL.revokeObjectURL(model);};},[converted]);
  function invalidate(){setLocalMode(false);setConverted(null);setBasis([]);setDirty(false);setPast([]);setFuture([]);setProgress(0);setStage('');setError('');}
  async function choose(files:File[]){
    if(!files.length||busy)return;
    if(!user){router.push('/sign-in?next=/upload');return;}
    try{
      const added:Item[]=[];
      for(const file of files){validateFile(file.name,file.size);validateSignature(extensionOf(file.name),new Uint8Array(await file.slice(0,65536).arrayBuffer()),file.size);added.push({id:crypto.randomUUID(),file,name:file.name,size:file.size,unit:['GLB','GLTF'].includes(extensionOf(file.name))?'m':'mm',translation:[0,0,0],rotation:[0,0,0]});}
      const next=[...items,...added];validateSources(next);setItems(next);if(!title)setTitle(next.length>1?'New assembly':files[0].name.replace(/\.[^.]+$/,'').replace(/[_-]/g,' '));invalidate();
    }catch(e){setError((e as Error).message);}finally{if(input.current)input.current.value='';}
  }
  function edit(id:string,patch:Partial<Item>){setPast(p=>[...p.slice(-29),items]);setFuture([]);setItems(old=>old.map(item=>item.id===id?{...item,...patch}:item));setDirty(true);setError('');if(patch.unit){setConverted(null);setBasis([]);}}
  function undo(){if(!past.length)return;setFuture(f=>[items,...f]);setItems(past[past.length-1]);setPast(p=>p.slice(0,-1));setDirty(true);}
  function redo(){if(!future.length)return;setPast(p=>[...p,items]);setItems(future[0]);setFuture(f=>f.slice(1));setDirty(true);}
  function cancel(){run.current++;operation.current?.abort();worker.current?.terminate();worker.current=null;setBusy(false);setStage('Preparation cancelled.');}
  async function prepare(){
    if(!items.length||busy)return;
    setLocalMode(true);setBusy(true);setError('');setProgress(0);setStage('Reading source files');
    const current=++run.current,abort=new AbortController();operation.current=abort;
    try{
      validateSources(items);const files:(SourceInput & {buffer:ArrayBuffer})[]=[];
      for(const item of items){
        const buffer=await item.file.arrayBuffer(),name=item.name;
        abort.signal.throwIfAborted();files.push({...validateSources([item])[0],name,size:buffer.byteLength,buffer});
      }
      setStage('Combining source geometry');
      const convertedData=await new Promise<{glb:ArrayBuffer;info:Converted['info'];sourceCenter:number[]}>((resolve,reject)=>{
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
      if(current!==run.current)return;setConverted({...convertedData,thumbnail});setBasis(validateSources(items));setDirty(false);setProgress(100);setStage('Combined assembly ready');
    }catch(e){if(current===run.current)setError((e as Error).name==='AbortError'?'Preparation cancelled.':(e as Error).message);}finally{if(current===run.current)setBusy(false);}
  }
  async function publish(e:React.FormEvent){
    e.preventDefault();if(!converted||dirty||!user||publishLock.current)return;publishLock.current=true;setBusy(true);setError('');setStage('Securing your assembly upload');
    try{
      const files=validateSources(items);
      const reserve=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'reserve',files,revisionOf:revisionOf||undefined,revisionLabel,revisionNotes})});const reservation=await reserve.json();if(!reserve.ok)throw Error(reservation.error);
      const blobs:Record<string,Blob>={glb:new Blob([converted.glb],{type:'model/gltf-binary'}),thumbnail:converted.thumbnail};items.forEach((item,i)=>{blobs[`source_${i}`]=item.file;});
      let count=0;for(const [kind,upload] of Object.entries(reservation.uploads) as [string,{path:string;token:string}][]){setStage(`Uploading ${kind.startsWith('source_')?items[Number(kind.slice(7))].name:kind}`);const result=await supabase()!.storage.from('models').uploadToSignedUrl(upload.path,upload.token,blobs[kind]);if(result.error)throw Error(result.error.message);setProgress(++count/Object.keys(blobs).length*90);}
      setStage('Validating all source files');const response=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'finalize',id:reservation.id,title,description,tags:tags.split(',').map(t=>t.trim()).filter(Boolean),visibility,tri_count:converted.info.triangles,part_count:converted.info.parts,bbox:converted.info.dimensions})});const result=await response.json();if(!response.ok)throw Error(result.error);
      notify('Your assembly and all original files are saved.');router.push(`/model/${result.id}`);
    }catch(e){setError((e as Error).message);}finally{publishLock.current=false;setBusy(false);}
  }
  return <><PlatformHeader/><main className="upload-page page-enter"><div className="page-heading"><span className="eyebrow">FROM PARTS TO A WHOLE</span><h1>Give your idea a space.</h1><p>One file or many. Combine your components into one assembly.<br/>Originals stay intact and private by default.</p></div>
    {authReady&&!user&&<div className="service-notice"><Link className="accent-text" href="/sign-in?next=/upload">Sign in to upload →</Link>{!backendConfigured&&' Cloud uploads need a Supabase connection.'}</div>}
    {user&&<p className="service-notice" role="status">{uploadNote}</p>}
    <div className="upload-layout"><div><input ref={input} className="sr-only" type="file" multiple disabled={busy} accept={formats.map(f=>'.'+f.toLowerCase()).join(',')} aria-label="Choose model files" onChange={e=>choose(Array.from(e.target.files??[]))}/>
    {!items.length?<div className={`dropzone ${dragging?'dragging':''}`} onDragOver={e=>{e.preventDefault();setDragging(true);}} onDragLeave={()=>setDragging(false)} onDrop={e=>{e.preventDefault();setDragging(false);choose(Array.from(e.dataTransfer.files));}}><UploadCloud size={42}/><h2>Bring the whole assembly.</h2><p>Drop one or several model files here.</p><button className="button secondary" onClick={()=>user?input.current?.click():router.push('/sign-in?next=/upload')}>Choose a file <ArrowUpRight size={15}/></button><span className="mono">UP TO {maxAssemblyFiles} FILES · 100 MB TOTAL</span></div>:<>
    <div className="assembly-files">{items.map((item,index)=><section className="assembly-file" key={item.id}><header><div>{index+1}. {item.name}<br/><small>{formatBytes(item.size)}</small></div><button aria-label={`Remove ${item.name}`} disabled={busy} onClick={()=>{setItems(old=>old.filter(i=>i.id!==item.id));invalidate();}}><X size={16}/></button></header><label className="source-unit">Source units<select aria-label={`Units for ${item.name}`} value={item.unit} disabled={busy||['STEP','STP','IGES','IGS','F3D'].includes(extensionOf(item.name))} onChange={e=>edit(item.id,{unit:e.target.value as Item['unit']})}><option value="mm">Millimeters</option><option value="m">Meters</option><option value="in">Inches</option></select></label><details><summary>Placement: translation (mm) and rotation (degrees)</summary><div className="placement-fields">{(['translation','rotation'] as const).flatMap(field=>['X','Y','Z'].map((axis,n)=><label key={field+axis}>{field==='translation'?'Move':'Rotate'} {axis}<input type="number" step="any" aria-label={`${field} ${axis} for ${item.name}`} value={item[field][n]} disabled={busy} onChange={e=>{const value=Number(e.target.value);const vector=[...item[field]] as [number,number,number];vector[n]=Number.isFinite(value)?value:0;edit(item.id,{[field]:vector});}}/></label>))}</div></details></section>)}</div>
    <div className="assembly-actions"><button className="button secondary" disabled={busy||items.length>=maxAssemblyFiles} onClick={()=>input.current?.click()}><Plus size={15}/> Add files</button><span className="assembly-help">{items.length} files · {formatBytes(items.reduce((n,i)=>n+i.size,0))} total</span></div><p className="assembly-help">Original positions are preserved. Files exported around separate origins may overlap—adjust placement above and prepare again. Files are grouped, not automatically mated.</p>
    <div className="action-row"><button type="button" disabled={busy||!past.length} onClick={undo}>Undo placement</button><button type="button" disabled={busy||!future.length} onClick={redo}>Redo placement</button></div>{(!converted||dirty)&&!busy&&!background&&<button className="button primary" onClick={prepare}>{dirty?'Re-prepare changed placement':'Prepare the model'} <Layers3 size={16}/></button>}{converted&&glbUrl&&basis.length===items.length&&<PlacementEditor url={glbUrl} basis={basis} items={items} center={converted.sourceCenter||[0,0,0]} onChange={(n,patch)=>edit(items[n].id,patch)}/>}
    {background&&user&&<BackgroundUpload key={user.id} items={items} defaultTitle={title} defaultVisibility={visibility} revisionOf={revisionOf} defaultRevisionLabel={revisionLabel} onLock={setBusy} onLocal={()=>setLocalMode(true)}/>}
    {converted&&<>{dirty&&<p role="status">Placement changed. Re-prepare before saving. The thumbnail below is from the previous preparation.</p>}<p className="assembly-help">{converted.info.parts} parts · {converted.info.dimensions.map(n=>n.toFixed(1)).join(' × ')} mm. Orbit the preview to check alignment before saving.</p><form className="upload-form" onSubmit={publish}>{revisionOf&&<fieldset><legend>New revision · existing model link and visibility are retained</legend><label>Revision name<input value={revisionLabel} required maxLength={80} onChange={e=>setRevisionLabel(e.target.value)}/></label><label>What changed?<textarea value={revisionNotes} maxLength={2000} onChange={e=>setRevisionNotes(e.target.value)}/></label></fieldset>}<img className="thumbnail-result" src={preview} alt="Generated assembly thumbnail"/><label>Model title<input value={title} onChange={e=>setTitle(e.target.value)} required maxLength={140}/></label><label>The story behind it<textarea value={description} onChange={e=>setDescription(e.target.value)} maxLength={5000}/></label><label>Tags<input value={tags} onChange={e=>setTags(e.target.value)} placeholder="Gears, Motion, Prototype"/></label><label>Who can see it?<select value={visibility} onChange={e=>setVisibility(e.target.value)}><option value="private">Private — only you</option><option value="unlisted">Unlisted — anyone with the link</option><option value="public">Public — share with everyone</option></select></label><button className="button primary" disabled={busy||dirty}>{busy?'Uploading…':revisionOf?'Save new revision':'Save your model'} <ArrowUpRight size={16}/></button></form></>}
    </>}
    {busy&&!background&&<div className="conversion-status" role="status"><div><Loader2 size={16}/>{stage}</div><div className="progress-track"><div style={{width:`${progress}%`}}/></div>{!publishLock.current&&<button className="text-button" onClick={cancel}>Cancel preparation</button>}</div>}{error&&<div className="form-error" role="alert" style={{marginTop:20}}>{error}</div>}<div className="format-badges">{['STEP','IGES','BREP','STL','OBJ','PLY','3MF','FBX','glTF','GLB'].map(f=><span key={f}>{f}</span>)}</div></div>
    <aside className="upload-notes"><h3>One assembly. Every original.</h3><div className="upload-note"><LockKeyhole/><div><h4>Private comes first.</h4><p>All source files share the model’s visibility. Download originals together as a ZIP, including the placement manifest.</p></div></div><div className="upload-note"><Layers3/><div><h4>Keep the original coordinates.</h4><p>STEP assemblies preserve their structure. Multiple files keep their relative positions; use per-file offsets for separate part exports. Preparation centers the entire assembly once.</p></div></div><p className="assembly-help">STEP/STP can process in the background when available. Other supported formats convert locally in your browser. No Autodesk cloud credentials are required.</p></aside></div></main></>;
}
