'use client';
import { useState, useMemo, useRef, useEffect, Suspense } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import * as THREE from 'three';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { CameraControls, GizmoHelper, GizmoViewcube, Grid, Html, Line } from '@react-three/drei';
import { ArrowLeft, ArrowUpRight, Bookmark, Check, ChevronDown, ChevronRight, Download, Eye, EyeOff, Box, Layers3, Maximize, Minimize, MousePointer2, Pause, Play, RotateCcw, Ruler, Scissors, Camera, X, Focus, CircleHelp, Grid2X2, Rotate3D, MessageSquarePlus, Info, Search, Move3D, Copy, Loader2 } from 'lucide-react';
import { PlatformHeader } from './platform-header';
import { Studio } from './three/studio';
import { ModelScene, type RenderMode, type MaterialPreset } from './three/model-scene';
import { SectionCap } from './three/section-cap';
import { useModel } from './three/use-model';
import { useApp } from './providers';
import { supabase } from '@/lib/supabase';
import { findSample, formatBytes, type ModelRecord } from '@/lib/catalog';
import {ModelRecorder} from './model-recorder';

type Annotation = { id: string; text: string; position: number[]; camera_view: number[] };
export default function ModelViewer({ id }: { id: string }) {
  const sample = findSample(id), router = useRouter();
  const [record, setRecord] = useState<ModelRecord | null>(sample ?? null);
  const [url, setUrl] = useState<string | null>(sample ? `/models/${id}.glb` : null);
  const [recordError, setRecordError] = useState('');
  const [uploader,setUploader] = useState<{name:string;handle:string|null}>({name:'Maker',handle:null});
  const { parts, progress, error } = useModel(url);
  const { user, notify } = useApp();
  const [selected, select] = useState<string | null>(null), [hovered, hover] = useState<string | null>(null), [hidden, setHidden] = useState(new Set<string>());
  // Navigation is not selection. Keep transient highlights quiet until the
  // wheel/orbit motion settles and the pointer deliberately moves again.
  const hoverBlockedUntil = useRef(0);
  const suppressHover = () => { hoverBlockedUntil.current = performance.now() + 220; hover(null); };
  const [explode, setExplode] = useState(0), [mode, setMode] = useState<RenderMode>('realistic'), [preset, setPreset] = useState<MaterialPreset>('original');
  const [playing, setPlaying] = useState(false), [turntable, setTurntable] = useState(false), [grid, setGrid] = useState(true);
  const [animationSpeed,setAnimationSpeed]=useState(1),[recording,setRecording]=useState(false);
  const recordingTurntable=useRef(false);
  const [section, setSection] = useState(false), [axis, setAxis] = useState<'x' | 'y' | 'z'>('x'), [cut, setCut] = useState(50);
  const [measure, setMeasure] = useState(false), [points, setPoints] = useState<THREE.Vector3[]>([]), [snap, setSnap] = useState('Surface');
  const [info, setInfo] = useState(false), [help, setHelp] = useState(false), [downloadOpen, setDownloadOpen] = useState(false), [saved, setSaved] = useState(false);
  const [treeSearch, setTreeSearch] = useState(''), [sidebar, setSidebar] = useState(true), [full, setFull] = useState(false), [mobileSettings, setMobileSettings] = useState(false);
  useEffect(() => { if (window.innerWidth < 768) setSidebar(false); }, []);
  const [annotate, setAnnotate] = useState(false), [annotations, setAnnotations] = useState<Annotation[]>([]), [pendingNote, setPendingNote] = useState<THREE.Vector3 | null>(null), [note, setNote] = useState('');
  const controls = useRef<CameraControls>(null), renderer = useRef<THREE.WebGLRenderer | null>(null), view = useRef<HTMLDivElement>(null);
  const stats = useMemo(() => { const box = new THREE.Box3(); let triangles = 0; parts.forEach(p => { box.union(new THREE.Box3().setFromObject(p.mesh, true)); triangles += (p.mesh.geometry.index?.count ?? p.mesh.geometry.attributes.position.count) / 3; }); return { size: box.isEmpty() ? new THREE.Vector3(150, 150, 80) : box.getSize(new THREE.Vector3()), center: box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3()), triangles }; }, [parts]);
  const scale = 6.5 / Math.max(...stats.size.toArray());
  const offset = (cut / 100 - .5) * 10;
  const plane = useMemo(() => new THREE.Plane(), []);
  plane.normal.set(axis === 'x' ? -1 : 0, axis === 'y' ? -1 : 0, axis === 'z' ? -1 : 0); plane.constant = offset;
  const selectedPart = parts.find(p => p.id === selected);
  const bbox = stats.size.toArray().map(v => v.toFixed(1));
  useEffect(() => {
    if (sample) { fetch('/models/manifest.json').then(r => r.json()).then(items => { const item = items.find((m: ModelRecord) => m.id === id); if (item) setRecord(item); }); return; }
    let cancelled = false;
    fetch(`/api/models/${id}`, { cache: 'no-store' }).then(async response => {
      const data = await response.json(); if (cancelled) return;
      if (!response.ok) { setRecordError(data.error); return; }
      setRecord(data.record as ModelRecord); setUrl(data.glbUrl); setAnnotations(data.annotations ?? []);
      setUploader({name:data.uploader,handle:data.uploaderHandle});
    }).catch(() => { if (!cancelled) setRecordError('The model could not be loaded. Check your connection and try again.'); });
    return () => { cancelled = true; };
  }, [id, sample]);
  useEffect(() => { const fn = () => setFull(Boolean(document.fullscreenElement)); document.addEventListener('fullscreenchange', fn); return () => document.removeEventListener('fullscreenchange', fn); }, []);
  useEffect(() => {
    if (!user) return;
    const modelId = sample ? `ca000000-0000-4000-8000-${String(['planetary-gearbox','spur-gear-pair','ball-bearing','bevel-gear-set','worm-drive','gear-pump'].indexOf(id) + 1).padStart(12, '0')}` : id;
    supabase()?.from('saved_models').select('model_id').eq('user_id', user.id).eq('model_id', modelId).then(({ data }) => setSaved(Boolean(data?.length)));
  }, [id, user, sample]);
  function pick(partId: string) {
    select(partId); const part = parts.find(p => p.id === partId); if (!part || !controls.current) return;
    const center = new THREE.Box3().setFromObject(part.mesh).getCenter(new THREE.Vector3()).multiplyScalar(scale);
    center.addScaledVector(new THREE.Vector3(...(part.mesh.userData.explode ?? [0, 0, 0])), explode * scale);
    const box = new THREE.Box3().setFromObject(part.mesh, true); box.min.multiplyScalar(scale); box.max.multiplyScalar(scale);
    box.translate(new THREE.Vector3(...(part.mesh.userData.explode ?? [0, 0, 0])).multiplyScalar(explode * scale));
    controls.current.fitToBox(box, true, { paddingTop: .6, paddingBottom: .6, paddingLeft: .6, paddingRight: .6 });
  }
  function presetView(name: string) {
    const positions: Record<string, [number, number, number]> = { front: [0, 0, 12], back: [0, 0, -12], top: [0, 12, .001], side: [12, 0, 0], iso: [8, 6, 10] };
    const rect = view.current?.querySelector('.viewer-canvas-wrap')?.getBoundingClientRect();
    const factor = rect ? Math.max(1, rect.height / rect.width * .9) : 1;
    const p = positions[name].map(v => v * factor) as [number, number, number]; controls.current?.setLookAt(...p, 0, 0, 0, true);
  }
  function reset() { setExplode(0); setHidden(new Set()); select(null); setSection(false); setMeasure(false); setPoints([]); setPlaying(false); setTurntable(false); presetView('iso'); }
  function toggleHide(id: string) { setHidden(previous => { const next = new Set(previous); next.has(id) ? next.delete(id) : next.add(id); return next; }); }
  async function save() {
    if (!user) { router.push(`/sign-in?next=${encodeURIComponent(`/model/${id}`)}`); return; }
    const client = supabase()!;
    const modelId = sample ? `ca000000-0000-4000-8000-${String(['planetary-gearbox','spur-gear-pair','ball-bearing','bevel-gear-set','worm-drive','gear-pump'].indexOf(id) + 1).padStart(12, '0')}` : id;
    const result = saved ? await client.from('saved_models').delete().eq('user_id', user.id).eq('model_id', modelId) : await client.from('saved_models').insert({ user_id: user.id, model_id: modelId });
    if (result.error) notify(`Could not save: ${result.error.message}`); else { setSaved(!saved); notify(saved ? 'Removed from your saved models.' : 'Saved to your workspace.'); }
  }
  async function download(original = false) {
    setDownloadOpen(false);
    try {
      let downloadUrl = `/models/${id}.glb`;
      if (!sample) {
        const response = await fetch(`/api/models/${id}`, { cache: 'no-store' }); const data = await response.json();
        if (!response.ok) throw Error(data.error ?? 'You do not have permission to download this file.');
        if(original && data.sources?.length>1){notify('Preparing original files and placement manifest…');const {downloadSources}=await import('@/lib/download-sources');await downloadSources(record?.title??'assembly',data.sources);return;}
        downloadUrl = original ? data.originalUrl : data.glbUrl;
      }
      const a = document.createElement('a'); a.href = downloadUrl; a.download = `${record?.title ?? 'model'}.${original ? record?.original_format?.toLowerCase() ?? 'glb' : 'glb'}`; a.click();
    } catch(e) { notify((e as Error).message); }
  }
  function screenshot() { if (!renderer.current) return; const a = document.createElement('a'); a.href = renderer.current.domElement.toDataURL('image/png'); a.download = `${id}-cadmium.png`; a.click(); notify('Your view, captured. PNG downloaded.'); }
  async function addNote() {
    if (!user || !pendingNote || !note.trim()) return;
    const camera = controls.current?.getPosition(new THREE.Vector3()).toArray() ?? [8, 6, 10];
    const { data, error } = await supabase()!.from('annotations').insert({ model_id: id, author_id: user.id, position: pendingNote.toArray(), normal: [0, 0, 1], camera_view: camera, text: note.trim() }).select().single();
    if (error) notify(error.message); else { setAnnotations(items => [...items, data]); setPendingNote(null); setNote(''); setAnnotate(false); }
  }
  const pointHandler = (event: { point: THREE.Vector3; mesh: THREE.Mesh; faceIndex?: number | null }) => {
    if (annotate) { setPendingNote(event.point.clone()); return; }
    let nearest = event.point.clone(), label = 'Surface';
    if (event.faceIndex != null) {
      const geometry = event.mesh.geometry, attr = geometry.attributes.position, indices = geometry.index;
      const vertices = [0, 1, 2].map(i => { const index = indices ? indices.getX(event.faceIndex! * 3 + i) : event.faceIndex! * 3 + i; return new THREE.Vector3().fromBufferAttribute(attr, index).applyMatrix4(event.mesh.matrixWorld); });
      let minDistance = .16;
      vertices.forEach(v => { const d = v.distanceTo(event.point); if (d < minDistance) { minDistance = d; nearest = v; label = 'Vertex'; } });
      if (label !== 'Vertex') vertices.forEach((v, i) => { const edge = new THREE.Line3(v, vertices[(i + 1) % 3]); const p = edge.closestPointToPoint(event.point, true, new THREE.Vector3()); const d = p.distanceTo(event.point); if (d < minDistance) { minDistance = d; nearest = p; label = 'Edge'; } });
    }
    setSnap(label); setPoints(previous => previous.length === 2 ? [nearest] : [...previous, nearest]);
  };
  if (recordError || error) return <><PlatformHeader /><div className="empty-state"><Box size={44} /><h1>A part of the unknown.</h1><p>{recordError || error}</p><Link href="/explore" className="button primary">Back to Explore <ArrowUpRight size={18} /></Link></div></>;
  return <div className="viewer-page"><PlatformHeader />
    <div className="model-topbar"><div className="model-breadcrumb"><Link href="/explore" aria-label="Back to explore"><ArrowLeft size={17} /></Link><span className="slash">/</span><span>{record?.title ?? 'Loading model'}</span><span className="tag subtle">{sample ? 'SAMPLE MODEL' : record?.visibility?.toUpperCase()}</span></div><div className="model-actions"><button className={`button small ghost ${saved ? 'accent-text' : ''}`} onClick={save}><Bookmark size={15} fill={saved ? 'currentColor' : 'none'} />{saved ? 'Saved' : 'Save'}</button><div className="dropdown-wrap"><button className="button small primary" onClick={() => setDownloadOpen(!downloadOpen)}>Download <ChevronDown size={14} /></button>{downloadOpen && <div className="dropdown"><button onClick={() => download(false)}>Optimized GLB <Download size={14} /></button><button onClick={() => download(true)}>Original ({record?.original_format ?? 'GLB'}) <Download size={14} /></button></div>}</div></div></div>
    <div className="viewer-workspace" ref={view}>
      <aside className={`part-panel ${sidebar ? '' : 'collapsed'}`}><div className="panel-heading"><span><Layers3 size={15} /> Model structure</span><span className="mono">{parts.length}</span></div><div className="part-search"><Search size={14} /><input aria-label="Search parts" placeholder="Find a part…" value={treeSearch} onChange={e => setTreeSearch(e.target.value)} /></div><div className="tree-root"><ChevronDown size={13} /><Box size={15} /><span>{record?.title}</span></div><div className="part-list">{parts.filter(p => p.name.toLowerCase().includes(treeSearch.toLowerCase())).map((p, i) => <div key={p.id} className={`part-row ${selected === p.id ? 'selected' : ''} ${hidden.has(p.id) ? 'hidden-part' : ''}`} onMouseEnter={() => hover(p.id)} onMouseLeave={() => hover(null)}><button className="part-select" onClick={() => pick(p.id)}><span className="tree-line" /><Box size={13} /><span>{p.name}</span></button><button aria-label={`${hidden.has(p.id) ? 'Show' : 'Hide'} ${p.name}`} onClick={() => toggleHide(p.id)}>{hidden.has(p.id) ? <EyeOff size={13} /> : <Eye size={13} />}</button></div>)}</div><button className="show-all" onClick={() => { setHidden(new Set()); select(null); }}><Eye size={14} /> Show all parts</button>
        <div className="panel-bottom"><div className="micro-label">MADE TO BE UNDERSTOOD</div><p>Every component.<br />A different perspective.</p><span className="mono">UNITS: MILLIMETERS</span></div>
      </aside>
      <main className="viewer-canvas-wrap" onWheelCapture={suppressHover} onPointerMoveCapture={event => { if (event.buttons) suppressHover(); }} onPointerLeave={() => hover(null)}>
        <div className="viewer-label"><span className="live-dot" /> LIVE VIEWPORT <span className="divider-dot">·</span> {mode.toUpperCase()}</div>
        <button className="panel-toggle icon-button" aria-label="Toggle part tree" onClick={() => { setSidebar(!sidebar); setMobileSettings(false); }}><Layers3 size={18} /></button>
        <button className="mobile-settings-toggle icon-button" aria-label="Toggle scene settings" onClick={() => { setMobileSettings(!mobileSettings); setSidebar(false); }}>{mobileSettings ? <X size={18} /> : <Layers3 size={18} />}</button>
        {!parts.length && <div className="model-loading"><div className="loading-orbit" /><span>Preparing your perspective</span><div className="progress-track"><div style={{ width: `${progress}%` }} /></div><span className="mono">{Math.round(progress)}%</span></div>}
        <Canvas frameloop="demand" dpr={[1, 2]} camera={{ position: [8, 6, 10], fov: 36, near: .05, far: 500 }} gl={{ antialias: true, stencil: true, preserveDrawingBuffer: true }} onCreated={({ gl }) => { gl.localClippingEnabled = true; renderer.current = gl; gl.setClearColor('#141a1c', 1); }} fallback={<div className="webgl-fallback"><img src={`/images/${sample?.id ?? 'planetary-gearbox'}.png`} alt={record?.title ?? 'Mechanical model'} /><p>WebGL is unavailable. Enable hardware acceleration to interact with this model.</p></div>}>
          <Studio />
          <Suspense fallback={null}><ModelScene parts={parts} selected={selected} hovered={hovered} hidden={hidden} explode={explode} mode={mode} preset={preset} playing={playing && !section} animationSpeed={animationSpeed} clipping={section ? [plane] : undefined} onSelect={pick} onHover={hover} onPoint={measure || annotate ? pointHandler : undefined} scale={scale} entrance={false} hoverBlockedUntil={hoverBlockedUntil} />
          {section && mode !== 'xray' && <SectionCap parts={parts} plane={plane} axis={axis} offset={offset} hidden={hidden} explode={explode} scale={scale} />}
          {grid && <Grid position={[0, -4.3, 0]} args={[30, 30]} cellSize={1} sectionSize={5} cellColor="#293336" sectionColor="#3a4649" fadeDistance={35} infiniteGrid />}
          {points.map((p, i) => <mesh key={i} position={p}><sphereGeometry args={[.04, 16, 12]} /><meshBasicMaterial color="#ff9668" depthTest={false} /></mesh>)}
          {points.length === 2 && <><Line points={points} color="#ff9668" lineWidth={1.5} dashed dashSize={.1} gapSize={.04} /><Html center position={points[0].clone().add(points[1]).multiplyScalar(.5)}><span className="measurement-label">{(points[0].distanceTo(points[1]) / scale).toFixed(2)} mm</span></Html></>}
          {annotations.map((a, i) => <Html key={a.id} position={a.position as [number, number, number]}><button className="hotspot" title={a.text} onClick={() => { controls.current?.setLookAt(...a.camera_view as [number,number,number], ...a.position as [number,number,number], true); notify(a.text); }}>{i + 1}</button></Html>)}
          </Suspense>
          <CameraControls ref={controls} makeDefault minDistance={2} maxDistance={60} dollySpeed={.35} smoothTime={.2} draggingSmoothTime={.12} onChange={suppressHover} />
          <GizmoHelper alignment="top-right" margin={[68, 100]}><GizmoViewcube color="#354144" hoverColor="#c99168" textColor="#d9e0dd" strokeColor="#536165" opacity={1} /></GizmoHelper>
          <ViewerMotion controls={controls} turntable={turntable} animationSpeed={animationSpeed} recording={recording} onDoubleClick={p => controls.current?.setTarget(p.x, p.y, p.z, true)} />
        </Canvas>
        <div className="view-presets">{['front','back','top','side','iso'].map(v => <button key={v} onClick={() => presetView(v)}>{v === 'iso' ? 'Isometric' : v}</button>)}</div>
        <div className="viewer-tools" role="toolbar" aria-label="Viewer tools">
          <Tool icon={<MousePointer2 size={19} />} title="Select" active={!measure && !section && !annotate} onClick={() => { setMeasure(false); setSection(false); setAnnotate(false); }} />
          <Tool icon={<Move3D size={19} />} title="Explode assembly" active={explode > 0} onClick={() => setExplode(explode > 0 ? 0 : .65)} />
          <Tool icon={<Scissors size={18} />} title="Section plane" active={section} onClick={() => { setSection(!section); setMeasure(false); setPlaying(false); }} />
          <Tool icon={<Ruler size={19} />} title="Measure distance" active={measure} onClick={() => { setMeasure(!measure); setSection(false); setPoints([]); setAnnotate(false); }} />
          <span className="tool-separator" />
          <Tool icon={playing ? <Pause size={18} /> : <Play size={18} />} title={playing ? 'Pause animation' : 'Play animation'} active={playing} onClick={() => { setPlaying(!playing); setSection(false); }} />
          <Tool icon={<Rotate3D size={19} />} title="Turntable" active={turntable} onClick={() => setTurntable(!turntable)} />
          <Tool icon={<Grid2X2 size={17} />} title="Toggle grid" active={grid} onClick={() => setGrid(!grid)} />
          <span className="tool-separator" />
          <Tool icon={<Camera size={19} />} title="Screenshot PNG" onClick={screenshot} />
          <Tool icon={<RotateCcw size={18} />} title="Reset view" onClick={reset} />
          <Tool icon={full ? <Minimize size={18} /> : <Maximize size={18} />} title="Fullscreen" onClick={() => { if (document.fullscreenElement) document.exitFullscreen(); else view.current?.requestFullscreen().catch(() => notify('Fullscreen is unavailable in this browser.')); }} />
        </div>
        {selectedPart && !measure && <div className="selection-card"><div><span className="micro-label">SELECTED COMPONENT</span><button aria-label="Deselect part" onClick={() => select(null)}><X size={14} /></button></div><strong>{selectedPart.name}</strong><span className="mono">{selectedPart.dimensions.map(v => v.toFixed(1)).join(' × ')} mm</span><div className="selection-actions"><button onClick={() => setHidden(new Set(parts.filter(p => p.id !== selected).map(p => p.id)))}><Focus size={13} /> Isolate</button><button onClick={() => toggleHide(selected!)}><EyeOff size={13} /> Hide</button></div></div>}
        {measure && <div className="tool-hint"><Ruler size={16} /><span>{points.length === 0 ? 'Pick the first point on the model' : points.length === 1 ? 'Pick a second point to measure' : `${(points[0].distanceTo(points[1]) / scale).toFixed(2)} mm · click to start another`}</span><small>{snap} snap</small><button onClick={() => { setMeasure(false); setPoints([]); }} aria-label="Close measurement"><X size={14} /></button></div>}
        {annotate && <div className="tool-hint"><MessageSquarePlus size={16} />Click a surface to pin your note.</div>}
        <div className="viewport-status"><span><span className="live-dot" /> {parts.length ? 'MODEL READY' : 'LOADING'}</span><span>{parts.length} PARTS <span className="divider-dot">·</span> {(stats.triangles / 1000).toFixed(1)}K TRIANGLES</span><button onClick={() => setHelp(true)}><CircleHelp size={14} /> Controls</button></div>
      </main>
      <aside className={`properties-panel ${mobileSettings ? 'mobile-open' : ''}`}><div className="panel-heading"><span>Scene settings</span><button aria-label="Model information" onClick={() => setInfo(!info)}><Info size={15} /></button></div>
        <section className="property-section"><div className="property-label">Appearance <span>01</span></div><label className="field-label" htmlFor="render-mode">Render mode</label><select id="render-mode" value={mode} onChange={e => setMode(e.target.value as RenderMode)}><option value="realistic">Realistic</option><option value="clay">Matte / clay</option><option value="wireframe">Wireframe</option><option value="xray">X-ray</option><option value="edges">Edges overlay</option></select><label className="field-label">Material</label><div className="material-swatches">{(['original','steel','aluminum','brass','plastic','carbon'] as MaterialPreset[]).map((m, i) => <button title={m} aria-label={`${m} material`} aria-pressed={preset === m} key={m} className={`swatch ${preset === m ? 'active' : ''}`} style={{ '--swatch': ['#949fa4','#60737e','#d4dbdb','#b88a51','#e57245','#272f32'][i] } as React.CSSProperties} onClick={() => setPreset(m)} />)}</div><span className="material-name">{preset === 'original' ? 'Original materials' : preset}</span></section>
        <section className="property-section"><div className="property-label">Animation & recording</div><div className="range-label"><span>Animation speed</span><output>{animationSpeed.toFixed(2)}×</output></div><input aria-label="Animation speed" type="range" min="0.25" max="3" step="0.25" value={animationSpeed} onChange={e=>setAnimationSpeed(Number(e.target.value))}/><div className="range-ends"><span>Slow · 0.25×</span><span>Fast · 3×</span></div><ModelRecorder name={record?.title||id} getCanvas={()=>renderer.current?.domElement??null} onActive={active=>{setRecording(active);if(active){recordingTurntable.current=!turntable&&(!playing||!parts.some(p=>p.mesh.userData.gearRatio));if(recordingTurntable.current)setTurntable(true);}else if(recordingTurntable.current){setTurntable(false);recordingTurntable.current=false;}}}/></section>
        <section className="property-section"><div className="property-label">Exploded view <span>02</span></div><div className="range-label"><span>Assembly separation</span><span className="mono accent-text">{Math.round(explode * 100)}%</span></div><input aria-label="Exploded view" type="range" min="0" max="100" value={explode * 100} onChange={e => setExplode(Number(e.target.value) / 100)} /><div className="range-ends"><span>Assembled</span><span>Exploded</span></div></section>
        <section className="property-section"><div className="property-label">Section analysis <button className={`switch ${section ? 'on' : ''}`} role="switch" aria-checked={section} aria-label="Enable section plane" onClick={() => { setSection(!section); setPlaying(false); }}><span /></button></div><p className="property-description">Look beyond the surface.</p><div className={`section-controls ${!section ? 'dimmed' : ''}`}><div className="axis-buttons">{(['x','y','z'] as const).map(a => <button key={a} className={axis === a ? 'active' : ''} onClick={() => { setAxis(a); setSection(true); setPlaying(false); }}>{a.toUpperCase()}</button>)}</div><input type="range" aria-label="Section plane position" min="0" max="100" value={cut} onChange={e => { setCut(Number(e.target.value)); setSection(true); setPlaying(false); }} /><div className="range-ends"><span>Plane position</span><span>{cut}%</span></div></div></section>
        <section className="property-section"><div className="property-label">Model dimensions <span>mm</span></div><div className="dimension-values">{['X','Y','Z'].map((a, i) => <div key={a}><span>{a}</span><strong>{bbox[i]}</strong></div>)}</div></section>
        <button className="annotation-button" onClick={() => { if (!user) router.push('/sign-in'); else if (record?.owner_id !== user.id) notify('Only the model owner can pin annotations.'); else { setAnnotate(!annotate); setMeasure(false); } }}><MessageSquarePlus size={16} /> Add annotation <span>+</span></button>
        <div className="model-attribution"><div className="avatar">C</div><div><strong>{sample ? 'CADmium originals' : uploader.handle ? <Link href={`/users/${uploader.handle}`}>{uploader.name} ↗</Link> : uploader.name}</strong><span>{sample ? 'CC0 · Free to explore & use' : `Added ${new Date(record?.created_at ?? Date.now()).toLocaleDateString()}`}</span></div></div>
      </aside>
    </div>
    {(info || help || pendingNote) && <div className="modal-backdrop" onClick={() => { setInfo(false); setHelp(false); setPendingNote(null); }}><section className="modal" role="dialog" aria-modal="true" aria-label={help ? 'Viewer controls' : pendingNote ? 'Add annotation' : 'Model information'} onClick={e => e.stopPropagation()}><button className="modal-close icon-button" aria-label="Close dialog" onClick={() => { setInfo(false); setHelp(false); setPendingNote(null); }}><X size={20} /></button>{pendingNote ? <><span className="eyebrow">LEAVE A LITTLE CONTEXT</span><h2>Pin your thinking.</h2><textarea autoFocus value={note} onChange={e => setNote(e.target.value)} maxLength={2000} placeholder="What's important about this point?" /><button className="button primary" onClick={addNote} disabled={!note.trim()}>Save annotation <ArrowUpRight size={17} /></button></> : help ? <><span className="eyebrow">A LITTLE GUIDANCE</span><h2>Make it your view.</h2><dl className="info-list"><dt>Orbit</dt><dd>Left-click + drag</dd><dt>Pan</dt><dd>Right-click + drag</dd><dt>Zoom</dt><dd>Scroll / pinch</dd><dt>Recenter</dt><dd>Double-click a surface</dd><dt>Select</dt><dd>Click a part or tree row</dd><dt>Preset views</dt><dd>View cube / labeled buttons</dd><dt>Keyboard</dt><dd>Tab through all tools, Enter to activate; arrow keys adjust sliders</dd></dl></> : <><span className="eyebrow">THE DETAILS</span><h2>{record?.title}</h2><p>{record?.description}</p><dl className="info-list"><dt>Format</dt><dd>{record?.original_format ?? 'GLB'}</dd><dt>File size</dt><dd>{record?.file_size ? formatBytes(record.file_size) : '—'}</dd><dt>Triangles</dt><dd>{Math.round(stats.triangles).toLocaleString()}</dd><dt>Parts</dt><dd>{parts.length}</dd><dt>Bounding box</dt><dd>{bbox.join(' × ')} mm</dd><dt>License</dt><dd>{sample ? 'CC0-1.0 · CADmium original' : 'Uploader retains rights'}</dd></dl>{sample && <p className="disclaimer">Educational visualization, not manufacturing-certified CAD. Inspect the mechanism, not a production fit.</p>}</>}</section></div>}
  </div>;
}
function Tool({ icon, title, active, onClick }: { icon: React.ReactNode; title: string; active?: boolean; onClick: () => void }) { return <button className={`viewer-tool ${active ? 'active' : ''}`} aria-label={title} title={title} aria-pressed={active} onClick={onClick}>{icon}<span className="tool-tooltip">{title}</span></button>; }
function ViewerMotion({ controls, turntable, onDoubleClick,animationSpeed,recording }: { controls: React.RefObject<CameraControls | null>; turntable: boolean; onDoubleClick: (point: THREE.Vector3) => void;animationSpeed:number;recording:boolean }) {
  const { gl, camera, scene, size, invalidate } = useThree();
  useEffect(() => { const factor = Math.max(1, size.height / size.width * .9); controls.current?.setLookAt(8*factor,6*factor,10*factor,0,0,0,false); invalidate(); }, [size.width, size.height, controls, invalidate]);
  useFrame((_, dt) => { if (turntable) { controls.current?.rotate(Math.min(dt,.05) * .17 * animationSpeed, 0, false); invalidate(); } if(recording)invalidate(); });
  useEffect(() => { const handler = (e: MouseEvent) => { const r = gl.domElement.getBoundingClientRect(); const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera); const hit = ray.intersectObjects(scene.children, true).find(h => h.object instanceof THREE.Mesh && h.object.visible && h.object.name); if (hit) onDoubleClick(hit.point); }; gl.domElement.addEventListener('dblclick', handler); return () => gl.domElement.removeEventListener('dblclick', handler); }, [gl, camera, scene, onDoubleClick]);
  return null;
}