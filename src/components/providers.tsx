'use client';
import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import type { User } from '@supabase/supabase-js';
import { usePathname } from 'next/navigation';
import { Check, X, Info } from 'lucide-react';
import { supabase } from '@/lib/supabase';

const AppContext = createContext({ user: null as User | null, authReady: false, theme: 'dark', toggleTheme: () => {}, notify: (_: string) => {} });
export const useApp = () => useContext(AppContext);
export function Providers({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [theme, setTheme] = useState('dark');
  const [notice, setNotice] = useState('');
  const pathname = usePathname();
  useEffect(() => {
    const saved = localStorage.getItem('cadmium-theme');
    if (saved === 'light') setTheme(saved);
    const client = supabase();
    if (!client) { setAuthReady(true); return; }
    client.auth.getUser().then(({ data }) => { setUser(data.user); setAuthReady(true); }).catch(() => { setUser(null); setAuthReady(true); setNotice('Could not verify your session. Please sign in again.'); });
    const { data } = client.auth.onAuthStateChange((_event, session) => { setUser(session?.user ?? null); setAuthReady(true); });
    return () => data.subscription.unsubscribe();
  }, []);
  useEffect(() => { document.documentElement.dataset.theme = pathname === '/' ? 'dark' : theme; }, [theme, pathname]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 5000); return () => clearTimeout(timer); }, [notice]);
  const toggleTheme = () => setTheme(t => { const next = t === 'dark' ? 'light' : 'dark'; localStorage.setItem('cadmium-theme', next); return next; });
  const notify = useCallback((message: string) => setNotice(message), []);
  return <AppContext.Provider value={{ user, authReady, theme, toggleTheme, notify }}>
    {children}
    {notice && <div className="toast" role="status"><Info size={18} /><span>{notice}</span><button aria-label="Dismiss notification" onClick={() => setNotice('')}><X size={16} /></button></div>}
  </AppContext.Provider>;
}