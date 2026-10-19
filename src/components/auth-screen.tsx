'use client';
import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, ArrowLeft, Mail, Loader2 } from 'lucide-react';
import { Brand } from './brand';
import { supabase, backendConfigured } from '@/lib/supabase';
import { useApp } from './providers';
import { safeAuthNext } from '@/lib/auth-redirect';
const Preview = dynamic(() => import('./three/preview'), { ssr: false });
export default function AuthScreen() {
  const [signup, setSignup] = useState(false), [mode, setMode] = useState('password'), [email, setEmail] = useState(''), [password, setPassword] = useState(''), [username, setUsername] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState('');
  const { user, authReady } = useApp(), router = useRouter();
  const destination = useRef('/dashboard');
  useEffect(() => { destination.current = safeAuthNext(new URLSearchParams(window.location.search).get('next')); }, []);
  // Capture the original destination once. Reading location.search during the
  // sign-in transition can otherwise replace /upload with a second /dashboard navigation.
  useEffect(() => { if (user) router.replace(destination.current); }, [user, router]);
  const callbackUrl = (next: string) => {
    const callback = new URL('/auth/callback', process.env.NEXT_PUBLIC_SITE_URL || location.origin);
    callback.searchParams.set('next', next); return callback.toString();
  };
  useEffect(() => { if (new URLSearchParams(window.location.search).get('error')) setError('That sign-in link expired or was already used. Request a fresh one below.'); }, []);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError(''); setSuccess('');
    const client = supabase(); if (!client) { setError('Accounts are not connected yet. You can explore all six sample models without signing in.'); return; }
    setBusy(true);
    try {
      const next = destination.current;
      const redirect = callbackUrl(next);
      if (mode === 'magic') { const { error } = await client.auth.signInWithOtp({ email, options: { emailRedirectTo: redirect } }); if (error) throw error; setSuccess('Check your inbox. Your sign-in link is on its way.'); }
      else if (signup) { const { error } = await client.auth.signUp({ email, password, options: { data: { username }, emailRedirectTo: redirect } }); if (error) throw error; setSuccess('Your workspace is almost ready. Confirm your email to continue.'); }
      else { const { error } = await client.auth.signInWithPassword({ email, password }); if (error) throw error; router.replace(next); }
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not sign in. Please try again.'); } finally { setBusy(false); }
  }
  async function google() {
    const client = supabase(); if (!client) { setError('Google sign-in becomes available after Supabase is configured.'); return; }
    if (busy) return;
    setBusy(true); setError('');
    try {
      const next = destination.current;
      const { error } = await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: callbackUrl(next) } });
      if (error) throw error;
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not open Google sign-in. Please try again.'); setBusy(false); }
  }
  return <main className="auth-page"><section className="auth-art"><Brand /><div className="auth-art-gear"><Preview kind="planetary" /></div><div className="auth-art-copy"><div className="eyebrow">A HOME FOR WHAT YOU MAKE</div><h2>Great things start<br />with a little curiosity.</h2><p>Save your discoveries. Share your perspective.<br />Give every idea a little room to grow.</p></div><div className="auth-art-footer"><span>CADMIUM / MADE FOR THE MAKERS</span><span>© 2026</span></div></section><section className="auth-form-area"><Link className="auth-back" href="/explore">Keep exploring <ArrowUpRight size={13} /></Link><span className="eyebrow">YOUR PERSONAL PERSPECTIVE</span><h1>{signup ? 'Make yourself at home.' : 'Good to see you.'}</h1><p className="auth-intro">{signup ? 'One account. A world of ideas to explore.' : 'Sign in to pick up where curiosity left off.'}</p>
    {!backendConfigured && <div className="service-notice"><strong>Guest preview is ready.</strong>Accounts and cloud storage need a Supabase connection. No pretend accounts, no local-only passwords. <Link href="/explore" className="accent-text">Explore the samples instead ↗</Link></div>}
    <div className="auth-tabs"><button className={mode === 'password' ? 'active' : ''} onClick={() => { setMode('password'); setError(''); }}>Email & password</button><button className={mode === 'magic' ? 'active' : ''} onClick={() => { setMode('magic'); setError(''); }}>Magic link</button></div>
    <form className="auth-form" onSubmit={submit}>{signup && mode === 'password' && <label>Your name<input value={username} onChange={e => setUsername(e.target.value)} required autoComplete="name" maxLength={60} placeholder="A curious maker" /></label>}<label>Email address<input type="email" value={email} onChange={e => setEmail(e.target.value)} required autoComplete="email" placeholder="you@example.com" /></label>{mode === 'password' && <label>Password<input type="password" minLength={8} value={password} onChange={e => setPassword(e.target.value)} required autoComplete={signup ? 'new-password' : 'current-password'} placeholder={signup ? 'At least 8 characters' : 'Your password'} /></label>}{error && <div role="alert" className="form-error">{error}</div>}{success && <div role="status" className="form-success">{success}</div>}<button type="submit" disabled={busy || !authReady} className="button primary">{busy ? <Loader2 size={16} className="spin" /> : mode === 'magic' ? <Mail size={15} /> : null}{mode === 'magic' ? 'Email me a sign-in link' : signup ? 'Create your workspace' : 'Sign in'}<ArrowUpRight size={16} /></button></form>
    <div className="auth-divider">OR CONTINUE WITH</div><button className="button secondary google-button" disabled={busy || !authReady} onClick={google}><span className="google-mark">G</span>Continue with Google</button><p className="auth-switch">{signup ? 'Already have a workspace?' : 'New around here?'}<button onClick={() => { setSignup(!signup); setError(''); setSuccess(''); }}>{signup ? 'Sign in' : 'Create an account'}</button></p><p className="auth-legal">By continuing, you agree to our <Link href="/legal">terms & privacy policy.</Link><br />Your private models stay yours.</p></section></main>;
}