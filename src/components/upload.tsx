'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { UploadCloud, ArrowUpRight, Box, ShieldCheck, Layers3, LockKeyhole, X, Check, Loader2, FileBox } from 'lucide-react';
import { PlatformHeader } from './platform-header';
import { useApp } from './providers';
import { formats, formatBytes } from '@/lib/catalog';
import { validateFile, validateSignature, extensionOf } from '@/lib/file-validation';
import { supabase, backendConfigured } from '@/lib/supabase';
import { createThumbnail } from '@/lib/thumbnail';
type Converted = { glb: ArrayBuffer; info: { triangles: number; parts: number; dimensions: number[] }; thumbnail: Blob };
export default function Upload() {
  const { user, authReady, notify } = useApp(), router = useRouter();
  const [file, setFile] = useState<File | null>(null), [dragging, setDragging] = useState(false), [progress, setProgress] = useState(0), [stage, setStage] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [converted, setConverted] = useState<Converted | null>(null), [preview, setPreview] = useState('');
  const [title, setTitle] = useState(''), [description, setDescription] = useState(''), [tags, setTags] = useState(''), [visibility, setVisibility] = useState('private'), [unit, setUnit] = useState('mm');
  const input = useRef<HTMLInputElement>(null), workerRef = useRef<Worker | null>(null);
  useEffect(() => () => workerRef.current?.terminate(), []);
  useEffect(() => { if (!converted) { setPreview(''); return; } const url = URL.createObjectURL(converted.thumbnail); setPreview(url); return () => URL.revokeObjectURL(url); }, [converted]);
  async function choose(picked?: File) {
    if (!picked) return; setError('');
    if (!user) { router.push('/sign-in?next=/upload'); return; }
    try { validateFile(picked.name, picked.size); validateSignature(extensionOf(picked.name), new Uint8Array(await picked.slice(0, 65536).arrayBuffer()), picked.size); setFile(picked); setTitle(picked.name.replace(/\.[^.]+$/, '').replace(/[_-]/g, ' ')); setConverted(null); setProgress(0); setStage(''); setUnit(['GLB','GLTF'].includes(extensionOf(picked.name)) ? 'm' : 'mm'); } catch (e) { setError((e as Error).message); }
  }
  async function convert() {
    if (!file) return; setBusy(true); setError(''); setProgress(0); setStage('Reading your file');
    workerRef.current?.terminate(); const worker = new Worker(new URL('../workers/conversion.worker.ts', import.meta.url)); workerRef.current = worker;
    const timeout = setTimeout(() => { worker.terminate(); setBusy(false); setError('Conversion took longer than 3 minutes. Try exporting fewer parts or a coarser STL mesh.'); }, 180000);
    worker.onerror = () => { clearTimeout(timeout); setBusy(false); setError('The conversion worker could not start. Reload the page and try again.'); worker.terminate(); };
    worker.onmessage = async ({ data }) => {
      if (data.type === 'progress') { setProgress(data.progress); setStage(data.stage); }
      if (data.type === 'error') { clearTimeout(timeout); setError(data.message); setBusy(false); worker.terminate(); }
      if (data.type === 'complete') {
        clearTimeout(timeout); worker.terminate();
        try { setStage('Rendering your thumbnail'); setProgress(95); const thumbnail = await createThumbnail(data.glb); setConverted({ ...data, thumbnail }); setProgress(100); setStage('Ready to share'); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
      }
    };
    const buffer = await file.arrayBuffer(); worker.postMessage({ buffer, filename: file.name, unit }, [buffer]);
  }
  async function publish(event: React.FormEvent) {
    event.preventDefault(); if (!file || !converted || !user) return; setBusy(true); setError(''); setStage('Securing your upload');
    try {
      const reserve = await fetch('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reserve', filename: file.name, size: file.size }) }); const reservation = await reserve.json(); if (!reserve.ok) throw new Error(reservation.error);
      const blobs: Record<string, Blob> = { original: file, glb: new Blob([converted.glb], { type: 'model/gltf-binary' }), thumbnail: converted.thumbnail };
      let count = 0;
      for (const [kind, upload] of Object.entries(reservation.uploads) as [string, { path: string; token: string }][]) { setStage(`Uploading ${kind}`); const { error } = await supabase()!.storage.from('models').uploadToSignedUrl(upload.path, upload.token, blobs[kind]); if (error) throw error; count++; setProgress(count / 3 * 90); }
      setStage('Validating stored files');
      const response = await fetch('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'finalize', id: reservation.id, filename: file.name, size: file.size, title, description, tags: tags.split(',').map(t => t.trim()).filter(Boolean), visibility, tri_count: converted.info.triangles, part_count: converted.info.parts, bbox: converted.info.dimensions }) }); const result = await response.json(); if (!response.ok) throw new Error(result.error);
      notify('Your model has a new home.'); router.push(`/model/${result.id}`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <><PlatformHeader /><main className="upload-page page-enter"><div className="page-heading"><span className="eyebrow">FROM YOUR WORKBENCH TO THE WORLD</span><h1>Give your idea a space.</h1><p>A little thing you made. A big thing you’re imagining.<br />Bring it into a whole new dimension.</p></div><div className="upload-steps"><span className={!converted ? 'active' : ''}>01 <span>Choose a model</span></span><i /><span className={converted ? 'active' : ''}>02 <span>Make it yours</span></span><i /><span>03 <span>Share your view</span></span></div>
    {authReady && !user && <div className="service-notice"><strong>Your work deserves a safe place.</strong><Link className="accent-text" href="/sign-in?next=/upload">Sign in to upload →</Link> · Public samples are always available without an account.{!backendConfigured && ' Cloud uploads will be available when Supabase is connected.'}</div>}
    <div className="upload-layout"><div>{!file ? <div className={`dropzone ${dragging ? 'dragging' : ''}`} onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={e => { e.preventDefault(); setDragging(false); choose(e.dataTransfer.files[0]); }}><UploadCloud size={42} /><h2>Drop your next discovery here.</h2><p>Drag a model into this space,<br />or find it on your computer.</p><button className="button secondary" onClick={() => user ? input.current?.click() : router.push('/sign-in?next=/upload')}>Choose a file <ArrowUpRight size={15} /></button><span className="mono">UP TO 100 MB · YOUR FILE STAYS PRIVATE BY DEFAULT</span><input ref={input} className="sr-only" type="file" accept={formats.map(f => `.${f.toLowerCase()}`).join(',')} aria-label="Choose model file" onChange={e => choose(e.target.files?.[0])} /></div> : <><div className="file-summary"><FileBox size={25} /><div>{file.name}<small>{formatBytes(file.size)} · {extensionOf(file.name)}</small></div><button aria-label="Remove file" disabled={busy} onClick={() => { setFile(null); setConverted(null); setError(''); }}><X size={17} /></button></div>{!converted && !busy && <div className="upload-form"><label>Source units<select value={unit} onChange={e => setUnit(e.target.value)} disabled={['STEP','STP','IGES','IGS'].includes(extensionOf(file.name))}><option value="mm">Millimeters (mm)</option><option value="m">Meters (m)</option><option value="in">Inches → converted to mm</option></select></label><button className="button primary" onClick={convert}>Prepare the model <Layers3 size={17} /></button></div>}{converted && <form className="upload-form" onSubmit={publish}><img className="thumbnail-result" src={preview} alt="Generated model preview" /><label>Model title<input value={title} onChange={e => setTitle(e.target.value)} required maxLength={140} /></label><label>The story behind it<textarea value={description} onChange={e => setDescription(e.target.value)} maxLength={5000} placeholder="What makes this model worth a closer look?" /></label><label>Tags<input value={tags} onChange={e => setTags(e.target.value)} placeholder="Gears, Motion, Prototype" /></label><label>Who can see it?<select value={visibility} onChange={e => setVisibility(e.target.value)}><option value="private">Private — only you</option><option value="unlisted">Unlisted — anyone with the link</option><option value="public">Public — share with everyone</option></select></label><button disabled={busy} className="button primary" type="submit">{busy ? 'Uploading…' : 'Save your model'} <ArrowUpRight size={16} /></button></form>}</>}{busy && <div className="conversion-status" role="status"><div><Loader2 size={17} />{stage}</div><div className="progress-track"><div style={{ width: `${progress}%` }} /></div><span className="mono">{Math.round(progress)}% · KEEP THIS TAB OPEN</span></div>}{error && <div className="form-error" role="alert" style={{ marginTop: 20 }}>{error}</div>}<div className="format-badges">{['STEP','IGES','BREP','STL','OBJ','PLY','3MF','FBX','glTF','GLB'].map(f => <span key={f}>{f}</span>)}</div></div><aside className="upload-notes"><h3>Made simple. Kept yours.</h3><div className="upload-note"><LockKeyhole /><div><h4>Private comes first.</h4><p>Only you can access your model until you choose to share it. Originals are protected, too.</p></div></div><div className="upload-note"><Layers3 /><div><h4>Your file, with a new perspective.</h4><p>CAD files are converted right in your browser. Your original stays intact alongside an optimized 3D preview.</p></div></div><div className="upload-note"><ShieldCheck /><div><h4>A home, not a handover.</h4><p>You keep the rights to your work. Download your original or GLB whenever you need it.</p></div></div><div className="upload-note"><Box /><div><h4>Bring the whole thing.</h4><p>Use a self-contained file. For glTF and FBX, embed textures and buffers rather than linking external resources.</p></div></div></aside></div></main></>;
}