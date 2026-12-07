'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { PlatformHeader } from './platform-header';
import { useApp } from './providers';
import { ModelCard } from './explore';
import type { ModelRecord } from '@/lib/catalog';
import type { PublicProfile } from '@/lib/profile-input';
import {Avatar} from './account-nav';
import {ProfilePhoto} from './profile-photo';
import {UploadActivity} from './upload-activity';
import {AccountSafety} from './account-safety';
import {TrustActions} from './trust-actions';
import { invalidateInbox } from '@/lib/notifications';

export function People() {
  const [query,setQuery] = useState(''), [offset,setOffset] = useState(0);
  const [profiles,setProfiles] = useState<PublicProfile[]>([]), [error,setError] = useState(''), [loading,setLoading] = useState(true);
  useEffect(() => {
    const abort = new AbortController(); setLoading(true);
    const timer = setTimeout(async () => {
      try { const r=await fetch(`/api/people?q=${encodeURIComponent(query)}&offset=${offset}`,{signal:abort.signal}); const d=await r.json(); if(!r.ok)throw Error(d.error); setProfiles(d.profiles);setError(''); }
      catch(e){if(!abort.signal.aborted)setError((e as Error).message);}
      finally{if(!abort.signal.aborted)setLoading(false);}
    },250);
    return()=>{clearTimeout(timer);abort.abort();};
  },[query,offset]);
  return <><PlatformHeader/><main className="community-page"><div className="page-heading"><span className="eyebrow">THE PEOPLE BEHIND THE PARTS</span><h1>Find your people.</h1><p>Search usernames or display names. Follow makers you want to keep close.</p></div><label className="community-search">Search people<input type="search" value={query} placeholder="Name or @username" onChange={e=>{setQuery(e.target.value);setOffset(0);}}/></label>{error&&<p role="alert" className="form-error">{error}</p>}{loading?<p role="status">Searching…</p>:<><div className="people-grid">{profiles.map(p=><Link className="person-card" href={`/users/${p.handle}`} key={p.id}><Avatar url={p.avatar_url} name={p.username} size={54}/><h2>{p.username}</h2><span>@{p.handle}</span><p>{p.bio||'A maker with a new perspective.'}</p><span className="accent-text">View profile ↗</span></Link>)}</div>{!profiles.length&&<p>No matching public profiles. <Link href="/settings">Set your username</Link> to make your profile discoverable.</p>}<div className="community-pagination"><button disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-24))}>Previous</button><button disabled={profiles.length<24} onClick={()=>setOffset(offset+24)}>Next</button></div></>}</main></>;
}

export function ProfileSettings() {
  const {user,authReady,refreshProfile}=useApp();
  const [profile,setProfile]=useState<PublicProfile|null>(null),[handle,setHandle]=useState(''),[name,setName]=useState(''),[bio,setBio]=useState('');
  const [error,setError]=useState(''),[success,setSuccess]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{if(!user)return;let alive=true;fetch('/api/profile').then(async r=>{const d=await r.json();if(!r.ok)throw Error(d.error);if(alive){setProfile(d.profile);setHandle(d.profile.handle??'');setName(d.profile.username);setBio(d.profile.bio??'');}}).catch(e=>{if(alive)setError(e.message);});return()=>{alive=false;};},[user]);
  async function save(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');setSuccess('');try{const r=await fetch('/api/profile',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({handle,username:name,bio})});const d=await r.json();if(!r.ok)throw Error(d.error);setProfile(d.profile);setHandle(d.profile.handle);refreshProfile();setSuccess('Profile saved. Your username is searchable.');}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  return <><PlatformHeader/><main className="community-page profile-editor"><div className="page-heading"><span className="eyebrow">MAKE IT YOURS</span><h1>Your public profile.</h1><p>Your email stays private. Your username, display name, bio and follow relationships are public.</p></div>{!authReady?<p>Opening settings…</p>:!user?<Link className="button primary" href="/sign-in?next=/settings">Sign in to edit your profile</Link>:<form className="upload-form" onSubmit={save}><ProfilePhoto/><label>Username<input aria-label="Username" value={handle} onChange={e=>setHandle(e.target.value.toLowerCase())} required pattern="[a-z][a-z0-9_]{2,29}" minLength={3} maxLength={30} placeholder="your_username" autoComplete="username"/><small>3–30 lowercase letters, digits or underscores. Starts with a letter. Changing it changes your profile URL.</small></label><label>Display name<input value={name} onChange={e=>setName(e.target.value)} required maxLength={60} autoComplete="name"/></label><label>Bio<textarea value={bio} onChange={e=>setBio(e.target.value)} maxLength={500} placeholder="What do you like to make?"/></label>{error&&<p role="alert" className="form-error">{error}</p>}{success&&<p role="status" className="form-success">{success}</p>}<button className="button primary" disabled={busy||!profile}>{busy?'Saving…':'Save profile'}</button>{profile?.handle&&<Link className="text-button" href={`/users/${profile.handle}`}>View your public profile ↗</Link>}</form>}{user&&<AccountSafety/>}</main></>;
}

type ProfileData={profile:PublicProfile;followers:number;following:number;isFollowing:boolean;isOwner:boolean;models:ModelRecord[]};
export function UserProfile({handle}:{handle:string}) {
  const {user}=useApp(),router=useRouter();
  const [data,setData]=useState<ProfileData|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[offset,setOffset]=useState(0);
  useEffect(()=>{let alive=true;fetch(`/api/people/${encodeURIComponent(handle)}?offset=${offset}`).then(async r=>{const d=await r.json();if(!r.ok)throw Error(d.error);if(alive){setData(d);setError('');}}).catch(e=>{if(alive)setError(e.message);});return()=>{alive=false;};},[handle,user,offset]);
  async function follow(){if(!user){router.push(`/sign-in?next=${encodeURIComponent('/users/'+handle)}`);return;}if(!data)return;setBusy(true);try{const r=await fetch(`/api/people/${handle}`,{method:data.isFollowing?'DELETE':'POST'});const d=await r.json();if(!r.ok)throw Error(d.error);setData({...data,isFollowing:d.following,followers:data.followers+(d.following?1:-1)});invalidateInbox();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  return <><PlatformHeader/><main className="community-page">{error&&<p role="alert" className="form-error">{error}</p>}{!data&&!error?<p>Opening profile…</p>:data&&<><header className="public-profile-heading"><Avatar url={data.profile.avatar_url} name={data.profile.username} size={72}/><div><span className="eyebrow">@{data.profile.handle}</span><h1>{data.profile.username}</h1><p>{data.profile.bio}</p><div className="follow-stats"><span>{data.followers} followers</span><span>{data.following} following</span></div></div>{data.isOwner?<Link className="button secondary" href="/settings">Edit profile</Link>:<button className={`button ${data.isFollowing?'secondary':'primary'}`} disabled={busy} aria-pressed={data.isFollowing} onClick={follow}>{busy?'Updating…':data.isFollowing?'Unfollow':'Follow'}</button>}</header><TrustActions userId={data.profile.id}/><UploadActivity profileId={data.profile.id} own={data.isOwner}/><h2 className="public-models-heading">Public models</h2>{data.models.length?<div className="model-grid">{data.models.map((m,i)=><ModelCard model={m} index={i} key={m.id}/>)}</div>:<p>No public models here yet. Private and unlisted models are never listed on profiles.</p>}<div className="community-pagination"><button disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-24))}>Previous</button><button disabled={data.models.length<24} onClick={()=>setOffset(offset+24)}>Next</button></div></>}</main></>;
}
