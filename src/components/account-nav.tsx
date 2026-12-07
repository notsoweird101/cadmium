'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ChevronDown, LogOut } from 'lucide-react';
import { useApp } from './providers';
import { supabase } from '@/lib/supabase';
import { ADMIN_VIEWER_HEADER } from '@/lib/admin';
import { useLiveInbox } from './live-inbox';

export function Avatar({url,name,size=32}:{url?:string|null;name:string;size?:number}) {
  const [failed,setFailed]=useState(false);
  useEffect(()=>setFailed(false),[url]);
  return <span className="account-avatar" style={{width:size,height:size}}>{url&&!failed?<img src={url} alt="" referrerPolicy="no-referrer" onError={()=>setFailed(true)}/>:name.slice(0,1).toUpperCase()}</span>;
}
export function AccountNav(){
  const {user,profile,authReady,notify}=useApp(),path=usePathname();
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false);
  const [adminId, setAdminId] = useState<string | null>(null);
  const liveChange = useLiveInbox()?.liveChange;
  const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>setOpen(false),[path,user?.id]);
  useEffect(() => {
    if (!open || !user) return;
    const abort = new AbortController();
    const id = user.id;
    fetch('/api/access', { cache: 'no-store', headers: { [ADMIN_VIEWER_HEADER]: id }, signal: abort.signal })
      .then(async r => r.ok ? await r.json() : null)
      .then(access => { if (!abort.signal.aborted) setAdminId(access?.role === 'admin' ? id : null); })
      .catch(() => { if (!abort.signal.aborted) setAdminId(null); });
    return () => abort.abort();
  }, [open, user?.id, liveChange]);
  useEffect(()=>{if(!open)return;const outside=(e:PointerEvent)=>{if(!root.current?.contains(e.target as Node))setOpen(false);};const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){setOpen(false);trigger.current?.focus();}};document.addEventListener('pointerdown',outside);document.addEventListener('keydown',key);return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',key);};},[open]);
  if(!authReady)return <span className="account-loading" aria-label="Checking account">Account…</span>;
  if(!user)return <Link href="/sign-in" className="sign-in-link">Sign in ↗</Link>;
  const name=profile?.username||user.user_metadata.username||user.user_metadata.full_name||'Your account';
  async function signOut(){setBusy(true);const result=await supabase()!.auth.signOut();setBusy(false);if(result.error)notify('Could not sign out. Please retry.');else setOpen(false);}
  return <div className="account-nav" ref={root}><button ref={trigger} className="account-trigger" aria-label={`Account: ${name}`} aria-haspopup="menu" aria-expanded={open} onClick={()=>setOpen(!open)}><Avatar url={profile?.avatar_url} name={name}/><span className="account-name">{name}</span><ChevronDown size={13}/></button>{open&&<div className="account-menu" role="menu" aria-label="Account menu"><span className="account-menu-label">{name}{profile?.handle&&<small>@{profile.handle}</small>}</span>{profile?.handle&&<Link role="menuitem" href={`/users/${profile.handle}`}>Your profile</Link>}<Link role="menuitem" href="/dashboard">Your workspace</Link><Link role="menuitem" href="/settings">Profile settings</Link><Link role="menuitem" href="/settings/security">Account security</Link>{adminId===user.id&&<Link role="menuitem" href="/admin">Administration</Link>}<Link role="menuitem" href="/people">Find people</Link><button role="menuitem" disabled={busy} onClick={signOut}><LogOut size={14}/>{busy?'Signing out…':'Sign out'}</button></div>}</div>;
}
