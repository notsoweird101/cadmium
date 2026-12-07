'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { authSignInPath, safeAuthNext } from '@/lib/auth-redirect';
import { canManageSecurity, readMfaState, type MfaState } from '@/lib/auth-security';
import { backendConfigured, supabase } from '@/lib/supabase';
import { AuthenticatorCodeForm } from './authenticator-code-form';
import { PlatformHeader } from './platform-header';
import { useApp } from './providers';
import styles from './account-security.module.css';

const path = '/settings/security';
type Enrollment = { id: string; qr: string; secret: string };
type Confirmation = { kind: 'remove'; id: string; name: string } | { kind: 'others' };

export default function AccountSecurity({ passwordUpdated }: { passwordUpdated: boolean }) {
  const { user, authReady } = useApp();
  return <><div className={styles.securityHeader}><PlatformHeader /></div><main className={`${styles.page} ${styles.forms}`}>
    <div className={styles.intro}>
      <Link href="/settings" className={`text-button ${styles.back}`}><ArrowLeft size={16} aria-hidden="true" /> Profile settings</Link>
      <h1>Account security</h1>
      <p>Manage authenticator apps and protect access to your CADmium account.</p>
    </div>
    {passwordUpdated && user && <p role="status" className="form-success">Your password was updated.</p>}
    {!authReady ? <p role="status">Opening security settings…</p> : user ? <SecurityControls key={user.id} /> : <section className={styles.card}>
      <p>{backendConfigured ? 'Sign in to manage your authenticators and sessions.' : 'Accounts are not connected yet.'}</p>
      <div className={styles.buttonRow}><Link className="button primary" href={backendConfigured ? authSignInPath(path) : '/explore'}>{backendConfigured ? 'Sign in' : 'Explore the samples'}</Link></div>
    </section>}
  </main></>;
}

function SecurityControls() {
  const [state, setState] = useState<MfaState | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [codeBusy, setCodeBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [destination, setDestination] = useState<string | null>(null);
  const confirmationHeading = useRef<HTMLHeadingElement>(null);
  const enrollmentHeading = useRef<HTMLHeadingElement>(null);
  const router = useRouter();

  useEffect(() => {
    let active = true;
    readMfaState(supabase()!).then(data => { if (active) setState(data); })
      .catch(() => { if (active) setError('Security settings are unavailable. Please try again.'); });
    return () => { active = false; };
  }, [attempt]);
  useEffect(() => {
    const next = new URLSearchParams(window.location.search).get('next');
    if (next) setDestination(safeAuthNext(next));
  }, []);
  useEffect(() => { if (confirmation) confirmationHeading.current?.focus(); }, [confirmation]);
  useEffect(() => { if (enrollment) enrollmentHeading.current?.focus(); }, [enrollment]);

  async function run(operation: () => Promise<void>, failure: string) {
    if (busy || codeBusy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try { await operation(); }
    catch { setError(failure); }
    finally { setBusy(false); }
  }

  async function requireRecentVerification() {
    // Re-read Supabase before every sensitive change; rendered state can be
    // stale after a factor change in another tab or after the time window ends.
    const current = await readMfaState(supabase()!);
    setState(current);
    if (canManageSecurity(current)) return true;
    setConfirmation(null);
    setError('Verify your identity again before making changes.');
    return false;
  }

  async function enroll(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('factorName') ?? '').trim();
    await run(async () => {
      if (!await requireRecentVerification()) return;
      const result = await supabase()!.auth.mfa.enroll({ factorType: 'totp', issuer: 'CADmium', ...(name && { friendlyName: name }) });
      if (result.error) throw result.error;
      // An SVG loaded as an image cannot run script. Encode the provider SVG
      // so its markup (including color fragments) survives in the data URL.
      const svg = result.data.totp.qr_code.replace(/^data:image\/svg\+xml;utf-8,/, '');
      setEnrollment({ id: result.data.id, qr: `data:image/svg+xml,${encodeURIComponent(svg)}`, secret: result.data.totp.secret });
    }, 'Could not start authenticator setup. Please try again.');
  }

  async function removeFactor(id: string, verified: boolean) {
    await run(async () => {
      if (verified && !await requireRecentVerification()) return;
      const client = supabase()!;
      const result = await client.auth.mfa.unenroll({ factorId: id });
      if (result.error) throw result.error;
      setEnrollment(null);
      setConfirmation(null);
      setMessage(verified ? 'Authenticator removed.' : 'Unfinished setup discarded.');
      // The provider can downgrade the AAL of the session that used this factor.
      // Do not keep presenting the cached assurance after removal.
      if (verified) {
        const refreshed = await client.auth.refreshSession();
        if (refreshed.error) throw refreshed.error;
      }
      setState(await readMfaState(client));
    }, 'Could not complete the change or refresh your session. Reload security settings and try again.');
  }

  async function signOutOthers() {
    await run(async () => {
      if (!await requireRecentVerification()) return;
      const result = await supabase()!.auth.signOut({ scope: 'others' });
      if (result.error) throw result.error;
      setConfirmation(null);
      setMessage('Other sessions were signed out. This browser is still signed in.');
    }, 'Could not sign out other sessions. Please try again.');
  }

  async function signInAgain() {
    await run(async () => {
      const result = await supabase()!.auth.signOut({ scope: 'local' });
      if (result.error) throw result.error;
      router.replace(authSignInPath(window.location.pathname + window.location.search));
    }, 'Could not sign out. Please try again.');
  }

  if (!state) return <section className={styles.card} aria-label="Session protection">{error ? <>
    <p role="alert" className="form-error">{error}</p>
    <div className={styles.buttonRow}><button className="button primary" type="button" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Retry</button></div>
  </> : <p role="status">Checking your session…</p>}</section>;

  const canManage = canManageSecurity(state);
  const blocked = busy || codeBusy || Boolean(enrollment) || Boolean(confirmation);
  const effectiveAal2 = state.level === 'aal2' && state.hasVerifiedFactor;
  return <>
    <section className={styles.card} aria-labelledby="verification-title">
      <div className={styles.status}>
        <h2 id="verification-title">Session verification</h2>
        <span className={styles.badge}>{effectiveAal2 ? 'AAL2 · Two factors verified' : 'AAL1 · Signed in'}</span>
      </div>
      <p>Admin actions require a two-factor session (AAL2), not just an admin role. Account security changes require a recent verification.</p>
      {!canManage && (state.hasVerifiedFactor ? <AuthenticatorCodeForm
        factors={state.totp} actionLabel="Verify this session" disabled={busy || Boolean(enrollment) || Boolean(confirmation)} onBusyChange={setCodeBusy}
        onVerified={async () => {
          setState(await readMfaState(supabase()!));
          setError('');
          setMessage('This session is verified. You can return to your workspace or continue with admin actions.');
        }}
      /> : <>
        <p>Sign in again to verify your identity before changing security settings.</p>
        <div className={styles.buttonRow}><button type="button" className="button secondary" disabled={blocked} onClick={signInAgain}>Sign in again</button></div>
      </>)}
      {effectiveAal2 && destination && destination !== path && <div className={styles.buttonRow}><Link className="button secondary" href={destination}>Return to the requested page</Link></div>}
    </section>
    <section className={styles.card} aria-labelledby="authenticators-title">
      <h2 id="authenticators-title">Authenticator apps</h2>
      <p>Use a six-digit code to verify new sign-ins. Keep a backup of your authenticator before replacing your phone.</p>
      {!state.totp.length && <p>No authenticator app is verified.</p>}
      {(state.totp.length > 0 || state.pending.length > 0) && <ul className={styles.factors}>
        {state.totp.map((factor, index) => {
          const name = factor.friendly_name || `Authenticator ${index + 1}`;
          return <li key={factor.id} className={styles.factor}>
            <span>{name}</span><div className={styles.buttonRow}><button type="button" className="button secondary" aria-label={`Remove ${name}`} disabled={blocked || !canManage} onClick={() => setConfirmation({ kind: 'remove', id: factor.id, name })}>Remove</button></div>
          </li>;
        })}
        {!enrollment && state.pending.map(factor => <li className={styles.factor} key={factor.id}><span>Unfinished setup{factor.friendly_name ? `: ${factor.friendly_name}` : ''}</span>
          <div className={styles.buttonRow}><button type="button" className="button secondary" disabled={blocked} onClick={() => removeFactor(factor.id, false)}>Discard setup</button></div>
        </li>)}
      </ul>}
      {enrollment ? <div className={styles.enrollment}>
        <h3 ref={enrollmentHeading} tabIndex={-1}>Connect your authenticator app</h3>
        <p>Scan the QR code or enter the setup key as a time-based code. Keep the setup key private.</p>
        {/* This provider-generated QR stays in memory and is never sent to an image optimizer. */}
        <img className={styles.qr} src={enrollment.qr} alt="Authenticator setup QR code" />
        <p>Manual setup key: <code className={styles.key}>{enrollment.secret}</code></p>
        <AuthenticatorCodeForm factors={[enrollment]} actionLabel="Verify and enable" disabled={busy} onBusyChange={setCodeBusy} onVerified={async () => {
          setEnrollment(null);
          setState(await readMfaState(supabase()!));
          setError('');
          setMessage('Authenticator added. Your new sign-ins now require an authenticator code.');
        }} />
        <div className={styles.buttonRow}><button type="button" className="button secondary" disabled={busy || codeBusy} onClick={() => removeFactor(enrollment.id, false)}>Cancel setup</button></div>
      </div> : canManage && <form className="auth-form" onSubmit={enroll} aria-busy={busy}>
        <label>New authenticator name (optional)<input name="factorName" maxLength={40} placeholder="e.g. My phone" disabled={blocked} /></label>
        <button type="submit" className="button primary" disabled={blocked}>Add an authenticator</button>
      </form>}
    </section>
    <section className={styles.card} aria-labelledby="sessions-title">
      <h2 id="sessions-title">Other sessions</h2>
      <p>Sign out everywhere else and keep this browser signed in. Other devices may retain access until their current access token expires.</p>
      <div className={styles.buttonRow}><button type="button" className="button secondary" disabled={blocked || !canManage} onClick={() => setConfirmation({ kind: 'others' })}>Sign out other sessions</button></div>
    </section>
    {confirmation && <section className={styles.confirmation} aria-labelledby="confirm-security-title">
      <h3 id="confirm-security-title" ref={confirmationHeading} tabIndex={-1}>{confirmation.kind === 'remove' ? `Remove ${confirmation.name}?` : 'Sign out all other sessions?'}</h3>
      <p>{confirmation.kind === 'remove' ? 'This app will no longer verify sign-ins. If it is your last authenticator, privileged admin actions will be unavailable until you set up another.' : 'This device stays signed in.'}</p>
      <div className={styles.buttonRow}>
        <button type="button" className="button primary" disabled={busy} onClick={() => confirmation.kind === 'remove' ? removeFactor(confirmation.id, true) : signOutOthers()}>{confirmation.kind === 'remove' ? 'Confirm removal' : 'Confirm sign-out'}</button>
        <button type="button" className="button secondary" disabled={busy} onClick={() => setConfirmation(null)}>Cancel</button>
      </div>
    </section>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {message && <p role="status" className="form-success">{message}</p>}
    <section className={styles.card} aria-labelledby="security-password-title">
      <h2 id="security-password-title">Password</h2>
      <p>Request a one-time reset link by email to set a new password.</p>
      <div className={styles.buttonRow}><Link className="button secondary" href={authSignInPath(path, { recovery: true })}>Request a password reset</Link></div>
    </section>
  </>;
}
