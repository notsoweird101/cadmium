'use client';
import {useEffect,useRef,useState} from 'react';
import {useApp} from './providers';
import {Avatar} from './account-nav';
import {avatarFormat} from '@/lib/avatar-validation';
export function ProfilePhoto(){
  const {profile,refreshProfile}=useApp();const [available,setAvailable]=useState<boolean|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');const input=useRef<HTMLInputElement>(null);
  useEffect(()=>{fetch('/api/profile/avatar').then(r=>r.json()).then(d=>setAvailable(d.available)).catch(()=>setAvailable(false));},[]);
  async function upload(file?:File){if(!file)return;setError('');setBusy(true);try{if(file.size>2*1024*1024)throw Error('Choose a photo of at most 2 MB.');avatarFormat(new Uint8Array(await file.arrayBuffer()));const body=new FormData();body.set('photo',file);const r=await fetch('/api/profile/avatar',{method:'POST',body});const d=await r.json();if(!r.ok)throw Error(d.error);refreshProfile();}catch(e){setError((e as Error).message);}finally{setBusy(false);if(input.current)input.current.value='';}}
  return <section className="profile-photo"><Avatar url={profile?.avatar_url} name={profile?.username||'Maker'} size={72}/><div><h2>Profile picture</h2><p>JPG, PNG or WebP · up to 2 MB · stored on Cloudinary</p><input ref={input} className="sr-only" type="file" accept="image/jpeg,image/png,image/webp" aria-label="Upload profile picture" disabled={!available||busy} onChange={e=>upload(e.target.files?.[0])}/><button type="button" className="button secondary" disabled={!available||busy} onClick={()=>input.current?.click()}>{busy?'Uploading…':'Upload picture'}</button>{available===false&&<p className="service-notice">Cloudinary setup is required before photo uploads are available.</p>}{error&&<p role="alert" className="form-error">{error}</p>}</div></section>;
}
