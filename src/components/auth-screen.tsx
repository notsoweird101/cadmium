'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, Mail, Loader2 } from 'lucide-react';
import { Brand } from './brand';
import { AuthenticatorCodeForm } from './authenticator-code-form';
import { useApp } from './providers';
import { backendConfigured, supabase } from '@/lib/supabase';
import { authCallbackUrl, safeAuthNext } from '@/lib/auth-redirect';
import { meetsNewPasswordPolicy, newPasswordHint, newPasswordMinimum, readMfaState, type MfaState } from '@/lib/auth-security';
import styles from './account-security.module.css';

const Preview = dynamic(() => import('./three/preview'), { ssr: false });
const disconnected = 'Accounts are not connected yet. You can still explore the sample models.';
const copy = {
  password: { title: 'Good to see you.', intro: 'Sign in to pick up where curiosity left off.', submit: 'Sign in' },
  signup: { title: 'Make yourself at home.', intro: 'One account. A world of ideas to explore.', submit: 'Create your workspace' },
  magic: { title: 'Good to see you.', intro: 'Sign in with a one-time link instead of a password.', submit: 'Email me a sign-in link' },
  recovery: { title: 'Reset your password.', intro: 'Request a one-time link and open it in this browser.', submit: 'Send reset link' },
};
type View = keyof typeof copy;

export default function AuthScreen() {
  const [view, setView] = useState<View>('password');
  const [busy, setBusy] = useState(false);
  const [codeBusy, setCodeBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [locationReady, setLocationReady] = useState(false);
  const [retry, setRetry] = useState(0);
  const [verification, setVerification] = useState<{ user: string; factors: MfaState['totp'] | null } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { user, authReady } = useApp(), router = useRouter();
  const userId = user?.id;
  const destination = useRef('/dashboard');

  useEffect(() => {
    // Read the original return path once, so the sign-in transition cannot
    // replace the requested destination with a later /dashboard navigation.
    const query = new URLSearchParams(window.location.search);
    destination.current = safeAuthNext(query.get('next'));
    const isRecovery = query.get('mode') === 'recovery';
    if (isRecovery) setView('recovery');
    if (query.has('error')) setError(isRecovery
      ? 'This reset link could not be used. Open it in the browser where you requested it, or request a new link.'
      : 'This sign-in link could not be used. Request a new link or sign in below.');
    setLocationReady(true);
  }, []);

  const awaitingVerification = Boolean(userId && view !== 'recovery');
  const result = awaitingVerification && verification?.user === userId ? verification : null;

  useEffect(() => {
    if (!locationReady || !authReady || !userId || view === 'recovery') return;
    let active = true;
    setVerification(null);
    const client = supabase();
    if (!client) return;
    readMfaState(client).then(state => {
      if (!active) return;
      if (state.hasVerifiedFactor && state.level !== 'aal2') setVerification({ user: userId, factors: state.totp });
      else router.replace(destination.current);
    }).catch(() => { if (active) setVerification({ user: userId, factors: null }); });
    return () => { active = false; };
  }, [authReady, locationReady, retry, router, userId, view]);

  useEffect(() => { if (result) heading.current?.focus(); }, [result]);

  function changeView(next: View) {
    setView(next);
    setError('');
    setSuccess('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || awaitingVerification) return;
    setError('');
    setSuccess('');
    const client = supabase();
    if (!client) { setError(disconnected); return; }

    const form = new FormData(event.currentTarget);
    const email = String(form.get('email') ?? '').trim();
    const password = String(form.get('password') ?? '');
    if (view === 'signup' && !meetsNewPasswordPolicy(password)) { setError(newPasswordHint); return; }
    setBusy(true);
    try {
      if (view === 'password') {
        const { error } = await client.auth.signInWithPassword({ email, password });
        if (error) throw error;
        return; // The session event starts the MFA check before any navigation.
      }
      const redirect = authCallbackUrl(window.location.origin, destination.current, view === 'recovery');
      if (view === 'recovery') {
        // Never distinguish an unknown account or report its provider state.
        await client.auth.resetPasswordForEmail(email, { redirectTo: redirect });
        setSuccess('If an account matches that address, a reset link is on its way. Open it in this browser.');
      } else if (view === 'magic') {
        const { error } = await client.auth.signInWithOtp({ email, options: { emailRedirectTo: redirect } });
        if (error) throw error;
        setSuccess('Check your inbox for a sign-in link. Open it in this browser.');
      } else {
        const { data, error } = await client.auth.signUp({ email, password, options: { data: { username: String(form.get('name') ?? '').trim() }, emailRedirectTo: redirect } });
        if (error && error.code !== 'user_already_exists' && error.code !== 'email_exists') throw error;
        if (!data.session) setSuccess('Check your inbox for next steps. If a confirmation link arrives, open it in this browser.');
      }
    } catch {
      setError(view === 'password' ? 'Invalid login credentials. Check your email and password, then try again.'
        : view === 'signup' ? 'Could not create your account. Please check the form and try again.'
        : view === 'magic' ? 'Could not send a sign-in link. Please try again later.' : 'Could not request a reset link. Please try again later.');
    } finally { setBusy(false); }
  }

  async function google() {
    if (busy) return;
    setError('');
    setSuccess('');
    const client = supabase();
    if (!client) { setError(disconnected); return; }
    setBusy(true);
    try {
      const { error } = await client.auth.signInWithOAuth({ provider: 'google', options: {
        redirectTo: authCallbackUrl(window.location.origin, destination.current),
      } });
      if (error) throw error;
    } catch { setError('Could not open Google sign-in. Please try again.'); setBusy(false); }
  }

  async function cancelSignIn() {
    setBusy(true);
    setError('');
    try {
      const response = await supabase()?.auth.signOut({ scope: 'local' });
      if (!response || response.error) throw new Error();
      setVerification(null);
      changeView('password');
    } catch { setError('Could not sign out. Please try again.'); }
    finally { setBusy(false); }
  }

  const standard = view !== 'recovery' && !awaitingVerification;
  const title = awaitingVerification ? result ? 'Verify your sign-in.' : 'Checking your sign-in…' : copy[view].title;
  return <main className="auth-page">
    <section className={`auth-art ${styles.art}`}>
      <Brand />
      <div className="auth-art-gear" aria-hidden="true"><Preview kind="planetary" /></div>
      <div className="auth-art-copy"><div className="eyebrow">A HOME FOR WHAT YOU MAKE</div><h2>Great things start<br />with a little curiosity.</h2><p>Save your discoveries. Share your perspective.<br />Give every idea a little room to grow.</p></div>
      <div className="auth-art-footer"><span>CADMIUM / MADE FOR THE MAKERS</span><span>© 2026</span></div>
    </section>
    <section className={`auth-form-area ${styles.forms}`} aria-labelledby="sign-in-title">
      {!awaitingVerification && <Link className="auth-back" href="/explore">Keep exploring <ArrowUpRight size={13} aria-hidden="true" /></Link>}
      <span className="eyebrow">YOUR PERSONAL PERSPECTIVE</span>
      <h1 id="sign-in-title" ref={heading} tabIndex={-1}>{title}</h1>
      <p className="auth-intro">{awaitingVerification ? 'An authenticator app helps protect access to your account.' : copy[view].intro}</p>
      {!backendConfigured && <div className="service-notice"><strong>Guest preview is ready.</strong>Accounts and cloud storage need a Supabase connection. No pretend accounts, no local-only passwords. <Link href="/explore" className="accent-text">Explore the samples instead ↗</Link></div>}
      {awaitingVerification ? <>
        {!result ? <p role="status">Checking your session…</p> : result.factors ? <AuthenticatorCodeForm
          factors={result.factors} actionLabel="Verify and continue" onBusyChange={setCodeBusy} disabled={busy}
          onVerified={async () => {
            const state = await readMfaState(supabase()!);
            if (state.level !== 'aal2') throw new Error();
            router.replace(destination.current);
          }}
        /> : <>
          <p role="alert" className="form-error">Could not check this session. Try again or sign out.</p>
          <button type="button" className="button primary" onClick={() => setRetry(value => value + 1)}>Retry verification</button>
        </>}
        {error && <p role="alert" className="form-error">{error}</p>}
        <button type="button" className={`text-button ${styles.back}`} disabled={busy || codeBusy} onClick={cancelSignIn}>Sign out and start over</button>
      </> : <>
        {standard && <div className="auth-tabs" role="group" aria-label="Sign-in method">
          <button type="button" className={view !== 'magic' ? 'active' : ''} aria-pressed={view !== 'magic'} disabled={busy} onClick={() => changeView('password')}>Email &amp; password</button>
          <button type="button" className={view === 'magic' ? 'active' : ''} aria-pressed={view === 'magic'} disabled={busy} onClick={() => changeView('magic')}>Magic link</button>
        </div>}
        <form className="auth-form" onSubmit={submit} aria-busy={busy}>
          {view === 'signup' && <label key="name">Your name<input name="name" required autoComplete="name" maxLength={60} placeholder="A curious maker" /></label>}
          <label key="email">Email address<input name="email" type="email" required autoComplete={view === 'recovery' || view === 'magic' ? 'email' : 'username'} autoCapitalize="none" spellCheck={false} placeholder="you@example.com" /></label>
          {(view === 'password' || view === 'signup') && <label key={view}>Password<input name="password" type="password" minLength={view === 'signup' ? newPasswordMinimum : undefined} required autoComplete={view === 'signup' ? 'new-password' : 'current-password'} aria-describedby={view === 'signup' ? 'signup-password-hint' : undefined} /></label>}
          {view === 'signup' && <p id="signup-password-hint" className={styles.hint}>{newPasswordHint}</p>}
          {view === 'password' && <button type="button" className={`text-button ${styles.forgot}`} disabled={busy} onClick={() => changeView('recovery')}>Forgot password?</button>}
          {error && <p role="alert" className="form-error">{error}</p>}
          {success && <p role="status" className="form-success">{success}</p>}
          <button type="submit" disabled={busy || !authReady || !locationReady} className="button primary">
            {busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : view === 'magic' || view === 'recovery' ? <Mail size={15} aria-hidden="true" /> : null}
            {copy[view].submit}<ArrowUpRight size={16} aria-hidden="true" />
          </button>
        </form>
        {standard ? <>
          <div className="auth-divider">OR CONTINUE WITH</div>
          <button type="button" className="button secondary google-button" disabled={busy || !authReady || !locationReady} onClick={google}><span className="google-mark" aria-hidden="true">G</span>Continue with Google</button>
          <p className="auth-switch">{view === 'signup' ? 'Already have a workspace?' : 'New around here?'} <button type="button" disabled={busy} onClick={() => changeView(view === 'signup' ? 'password' : 'signup')}>{view === 'signup' ? 'Sign in' : 'Create an account'}</button></p>
          <p className="auth-legal">By continuing, you agree to our <Link href="/legal">terms &amp; privacy policy.</Link><br />Your private models stay yours.</p>
        </> : <button type="button" className={`text-button ${styles.back}`} disabled={busy} onClick={() => changeView('password')}>Back to sign in</button>}
      </>}
    </section>
  </main>;
}
