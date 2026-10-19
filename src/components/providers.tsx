'use client';
import { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import type { User } from '@supabase/supabase-js';
import { usePathname } from 'next/navigation';
import { Check, X, Info } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import type { PublicProfile } from '@/lib/profile-input';

const AppContext = createContext({ user: null as User | null, profile: null as PublicProfile | null, refreshProfile: () => {}, authReady: false, theme: 'dark', toggleTheme: () => {}, notify: (_: string) => {} });
export const useApp = () => useContext(AppContext);
export function Providers({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profile,setProfile]=useState<PublicProfile|null>(null),[profileRevision,setProfileRevision]=useState(0);
  const authRevision=useRef(0);
  const refreshProfile=useCallback(()=>setProfileRevision(n=>n+1),[]);
  const [theme, setTheme] = useState('dark');
  const [notice, setNotice] = useState('');
  const pathname = usePathname();
  useEffect(() => {
    const saved = localStorage.getItem('cadmium-theme');
    if (saved === 'light') setTheme(saved);
    const client = supabase();
    if (!client) { setAuthReady(true); return; }
    let alive=true;
    // Session events take precedence over an earlier pending getUser response.
    // Otherwise a stale anonymous response can overwrite a successful sign-in.
    const version=authRevision.current;
    const { data } = client.auth.onAuthStateChange((_event, session) => { if(!alive)return;authRevision.current++;setUser(session?.user ?? null);setAuthReady(true); });
    client.auth.getUser().then(({ data }) => { if(alive&&authRevision.current===version){setUser(data.user);setAuthReady(true);} }).catch(() => { if(alive&&authRevision.current===version){setUser(null);setAuthReady(true);} });
    return () => {alive=false;data.subscription.unsubscribe();};
  }, []);
  useEffect(()=>{
    setProfile(null);if(!user)return;
    const abort=new AbortController();
    fetch('/api/profile',{cache:'no-store',signal:abort.signal}).then(r=>r.json()).then(d=>{if(!abort.signal.aborted&&d.profile?.id===user.id)setProfile(d.profile);}).catch(()=>{});
    return()=>abort.abort();
  },[user?.id,profileRevision]);
  useEffect(() => { document.documentElement.dataset.theme = pathname === '/' ? 'dark' : theme; }, [theme, pathname]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 5000); return () => clearTimeout(timer); }, [notice]);
  const toggleTheme = () => setTheme(t => { const next = t === 'dark' ? 'light' : 'dark'; localStorage.setItem('cadmium-theme', next); return next; });
  const notify = useCallback((message: string) => setNotice(message), []);
  return <AppContext.Provider value={{ user, profile, refreshProfile, authReady, theme, toggleTheme, notify }}>
    {children}
    {notice && <div className="toast" role="status"><Info size={18} /><span>{notice}</span><button aria-label="Dismiss notification" onClick={() => setNotice('')}><X size={16} /></button></div>}
  </AppContext.Provider>;
}