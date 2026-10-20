'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Plus, Bookmark, Box, ArrowUpRight, Copy, Trash2, LogOut, Pencil, X } from 'lucide-react';
import { PlatformHeader } from './platform-header';
import { ModelCard } from './explore';
import { useApp } from './providers';
import { supabase } from '@/lib/supabase';
import { type ModelRecord } from '@/lib/catalog';
import { UploadActivity } from './upload-activity';
import {WorkspaceTools} from './workspace-tools';
export default function Dashboard() {
  const { user, authReady, notify } = useApp();
  const [displayName,setDisplayName] = useState('');
  useEffect(() => { if (!user) return; let alive=true; fetch('/api/profile').then(r=>r.json()).then(d=>{if(alive&&d.profile)setDisplayName(d.profile.username);}).catch(()=>{}); return()=>{alive=false;}; },[user]);
  const [tab, setTab] = useState('uploads'), [models, setModels] = useState<ModelRecord[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [deleting, setDeleting] = useState<ModelRecord | null>(null), [editing, setEditing] = useState<ModelRecord | null>(null), [editTitle, setEditTitle] = useState(''), [editDescription, setEditDescription] = useState('');
  useEffect(() => {
    if (!user) { setLoading(false); return; } const client = supabase()!; let alive = true; setLoading(true); setError('');
    async function fetchModels() {
      const response = tab === 'uploads' ? await client.from('models').select('*').eq('owner_id', user!.id).order('created_at', { ascending: false }) : await client.from('saved_models').select('models(*)').eq('user_id', user!.id).order('created_at', { ascending: false });
      if (response.error) throw response.error;
      const items = tab === 'uploads' ? response.data : response.data?.map((row: Record<string, unknown>) => row.models).filter(Boolean);
      const visible = await Promise.all((items ?? []).map(async (m: any) => { const { data } = m.thumbnail_path ? await client.storage.from('models').createSignedUrl(m.thumbnail_path, 300) : { data: null }; return { ...m, category: m.visibility, parts: m.part_count, thumbnail_url: data?.signedUrl } as ModelRecord; }));
      if (alive) setModels(visible);
    }
    fetchModels().catch(e => { if (alive) setError(e.message); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [user, tab]);
  async function changeVisibility(m: ModelRecord, visibility: string) { const { error } = await supabase()!.from('models').update({ visibility }).eq('id', m.id).eq('owner_id', user!.id); if (error) notify(error.message); else { setModels(items => items.map(item => item.id === m.id ? { ...item, visibility: visibility as ModelRecord['visibility'] } : item)); notify(`Model is now ${visibility}.`); } }
  async function remove() {
    if (!deleting) return;
    try {
      const response = await fetch(`/api/models/${deleting.id}`, { method: 'DELETE' });
      const result = await response.json();
      if (!response.ok) { notify(result.error ?? 'Could not delete the model.'); return; }
      if (result.cleanupPending) notify('Model removed. File cleanup requires a retry by the storage administrator.');
      setModels(items => items.filter(m => m.id !== deleting.id)); setDeleting(null);
    } catch { notify('Could not delete the model. Check your connection and try again.'); }
  }
  async function saveEdit(e: React.FormEvent) { e.preventDefault(); if (!editing) return; const { error } = await supabase()!.from('models').update({ title: editTitle, description: editDescription }).eq('id', editing.id).eq('owner_id', user!.id); if (error) notify(error.message); else { setModels(items => items.map(m => m.id === editing.id ? { ...m, title: editTitle, description: editDescription } : m)); setEditing(null); notify('Model details updated.'); } }
  return <><PlatformHeader />{!authReady ? <div className="empty-state"><p>Opening your workspace…</p></div> : !user ? <div className="empty-state"><Bookmark size={42} /><span className="eyebrow">A SPACE OF YOUR OWN</span><h1>Keep your curiosity close.</h1><p>Sign in to collect the models that inspire you, upload your own creations, and pick up where you left off.</p><Link className="button primary" href="/sign-in?next=/dashboard">Open your workspace <ArrowUpRight size={18} /></Link><Link className="text-button" href="/explore">Or keep exploring <ArrowUpRight size={14} /></Link></div> : <main className="dashboard-page page-enter"><div className="dashboard-heading"><div><span className="eyebrow">YOUR PERSONAL COLLECTION</span><h1>A little space. All yours.</h1><p>Welcome back, {displayName || user.user_metadata.username || 'Maker'}. What will you discover today?</p></div><Link className="button primary" href="/upload">Upload a model <Plus size={17} /></Link></div><details className="workspace-drawer" open><summary>Continue, collections & updates</summary><WorkspaceTools/></details><UploadActivity profileId={user.id} own/><div className="dashboard-tabs"><button className={tab === 'uploads' ? 'active' : ''} onClick={() => setTab('uploads')}>My uploads</button><button className={tab === 'saved' ? 'active' : ''} onClick={() => setTab('saved')}>Saved models</button><button style={{ marginLeft: 'auto' }} onClick={() => supabase()!.auth.signOut()}>Sign out <LogOut size={12} /></button></div>{error && <div role="alert" className="form-error">{error}</div>}{loading ? <div className="empty-state"><p>Gathering your models…</p></div> : !models.length ? <div className="empty-state">{tab === 'uploads' ? <Box size={40} /> : <Bookmark size={40} />}<h2>{tab === 'uploads' ? 'Your next idea belongs here.' : 'A collection starts with curiosity.'}</h2><p>{tab === 'uploads' ? 'Upload your first model and give it a new perspective.' : 'Find something you love in Explore, then hit Save.'}</p><Link className="button secondary" href={tab === 'uploads' ? '/upload' : '/explore'}>{tab === 'uploads' ? 'Upload your first model' : 'Find your first favorite'} <ArrowUpRight size={16} /></Link></div> : <div className="model-grid">{models.map((m, i) => <div key={m.id}><ModelCard model={m} index={i} />{tab === 'uploads' && <div className="dashboard-card-actions"><select aria-label={`Visibility for ${m.title}`} value={m.visibility} onChange={e => changeVisibility(m, e.target.value)}><option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option></select><button onClick={() => { setEditing(m); setEditTitle(m.title); setEditDescription(m.description); }}><Pencil size={12} />Edit</button><button onClick={async () => { await navigator.clipboard.writeText(`${location.origin}/model/${m.id}`); notify(m.visibility === 'private' ? 'Link copied. This model is still private: only you can open it.' : 'Share link copied.'); }}><Copy size={12} />Link</button><button aria-label={`Delete ${m.title}`} onClick={() => setDeleting(m)}><Trash2 size={13} /></button></div>}</div>)}</div>}</main>}
    {(deleting || editing) && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label={deleting ? 'Delete model' : 'Edit model'}><button className="modal-close icon-button" aria-label="Close" onClick={() => { setDeleting(null); setEditing(null); }}><X size={18} /></button>{deleting ? <><h2>Remove this model?</h2><p>“{deleting.title}” and its files will be permanently deleted. This cannot be undone.</p><div className="hero-actions"><button className="button secondary" onClick={() => setDeleting(null)}>Keep it</button><button className="button primary" onClick={remove}>Delete model</button></div></> : <form className="upload-form" onSubmit={saveEdit}><h2>A little more context.</h2><label>Title<input value={editTitle} onChange={e => setEditTitle(e.target.value)} required maxLength={140} /></label><label>Description<textarea value={editDescription} onChange={e => setEditDescription(e.target.value)} maxLength={5000} /></label><button className="button primary">Save changes <ArrowUpRight size={15} /></button></form>}</section></div>}
  </>;
}