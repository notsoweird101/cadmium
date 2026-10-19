'use client';
import { useState, useEffect } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { ArrowUpRight, ArrowRight, Search, SlidersHorizontal, Box, Layers3, Plus, X, ChevronDown } from 'lucide-react';
import { PlatformHeader } from './platform-header';
import { samples, type ModelRecord } from '@/lib/catalog';
import { supabase } from '@/lib/supabase';
import { useApp } from './providers';
const Preview = dynamic(() => import('./three/preview'), { ssr: false });
export function ModelCard({ model, index = 0 }: { model: ModelRecord; index?: number }) {
  const [hover, setHover] = useState(false), [imageError, setImageError] = useState(false);
  return <Link href={`/model/${model.id}`} className="model-card" style={{ animationDelay: `${index * 65}ms` }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onFocus={() => setHover(true)} onBlur={() => setHover(false)}>
    <div className={`card-visual card-visual-${model.kind ?? 'custom'}`}>
      <span className="card-index mono">0{index + 1} / {model.category ?? 'COMMUNITY'}</span>
      {model.featured && <span className="card-featured">CURATOR'S PICK <span>✳</span></span>}
      {model.kind && (hover || imageError) ? <Preview kind={model.kind} active={hover} /> : <img loading="lazy" src={model.kind ? `/images/${model.id}.png` : model.thumbnail_url ?? '/images/planetary-gearbox.png'} alt={model.title} onError={() => setImageError(true)} />}
      <span className="card-open"><ArrowUpRight size={20} /></span><span className="card-grid-mark">+</span><span className="card-format">GLB</span>
    </div><div className="card-info"><div><h3>{model.title}</h3><p>{model.kind ? 'CADmium originals' : 'Community model'} <span>·</span> {model.parts ?? model.part_count ?? 0} parts</p></div><ArrowUpRight size={19} /></div><div className="card-tags">{model.tags.slice(0, 2).map(tag => <span key={tag}>{tag}</span>)}<span className="free-label">FREE TO EXPLORE</span></div>
  </Link>;
}
export default function Explore() {
  const [search, setSearch] = useState(''), [category, setCategory] = useState('All models'), [sort, setSort] = useState('curated'), [models, setModels] = useState(samples);
  const { notify } = useApp();
  useEffect(() => { const client = supabase(); if (!client) return; const systemIds = samples.map((_, i) => `ca000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`); client.from('models').select('*').eq('visibility', 'public').not('id', 'in', `(${systemIds.join(',')})`).order('created_at', { ascending: false }).limit(100).then(async ({ data, error }) => { if (error) { notify('Community models are temporarily unavailable. Original samples are ready to explore.'); return; } const publicModels = await Promise.all((data ?? []).map(async m => { const { data: signed } = m.thumbnail_path ? await client.storage.from('models').createSignedUrl(m.thumbnail_path, 300) : { data: null }; return { ...m, parts: m.part_count, category: 'Community', thumbnail_url: signed?.signedUrl } as ModelRecord; })); setModels([...samples, ...publicModels]); }); }, [notify]);
  const filtered = models.filter(m => (category === 'All models' || (category === 'Motion' ? m.tags.includes('Motion') : m.category === category || m.tags.includes(category))) && `${m.title} ${m.tags.join(' ')} ${m.description}`.toLowerCase().includes(search.toLowerCase())).sort((a, b) => sort === 'name' ? a.title.localeCompare(b.title) : sort === 'parts' ? b.parts - a.parts : 0);
  return <><PlatformHeader /><main className="explore-page page-enter"><section className="explore-heading"><div><div className="eyebrow"><span className="orange-line" /> A LIBRARY OF POSSIBILITIES</div><h1>Built to be<br /><span className="muted-heading">looked into.</span></h1><p>Get closer to great engineering. Open a model.<br className="desktop-only" /> Take it apart. Find a new perspective.</p></div><div className="explore-feature-note"><div className="outline-orbit"><Box size={28} strokeWidth={1} /></div><span className="mono">NOT JUST A PREVIEW.<br />A WHOLE NEW POINT OF VIEW.</span><Link href="/upload">Share something you made <ArrowUpRight size={16} /></Link></div></section>
    <div className="catalog-toolbar"><div className="category-tabs">{['All models','Assemblies','Gears','Bearings','Motion'].map(c => <button key={c} className={category === c ? 'active' : ''} onClick={() => setCategory(c)}>{c}{c === 'All models' && <span>{models.length.toString().padStart(2, '0')}</span>}</button>)}</div><div className="catalog-controls"><div className="catalog-search"><Search size={16} /><input value={search} onChange={e => setSearch(e.target.value)} aria-label="Search models" placeholder="Find your next discovery" />{search && <button onClick={() => setSearch('')} aria-label="Clear search"><X size={14} /></button>}</div><select aria-label="Sort models" value={sort} onChange={e => setSort(e.target.value)}><option value="curated">Curated</option><option value="name">Name A–Z</option><option value="parts">Most parts</option></select></div></div>
    <div className="results-bar"><span className="mono">{String(filtered.length).padStart(2, '0')} MODELS / ENDLESS PERSPECTIVES</span><span><span className="live-dot" /> Interactive in your browser</span></div>
    {filtered.length ? <div className="model-grid">{filtered.map((m, i) => <ModelCard key={m.id} model={m} index={i} />)}</div> : <div className="empty-state"><Search size={36} /><h2>No parts in this drawer.</h2><p>Try another search or explore a different category.</p><button className="button secondary" onClick={() => { setSearch(''); setCategory('All models'); }}>Reset filters</button></div>}
    <section className="share-banner"><div><span className="eyebrow">GOOD IDEAS DESERVE TO BE SEEN</span><h2>What are you working on?</h2><p>Give your next creation a space of its own.</p></div><Link className="button primary" href="/upload">Upload your model <Plus size={18} /></Link><div className="banner-orbit" aria-hidden="true" /></section>
  </main><footer className="platform-footer"><span>© {new Date().getFullYear()} CADmium</span><span>A new perspective on the things we make.</span><Link href="/">Back to the story <ArrowUpRight size={14} /></Link></footer></>;
}