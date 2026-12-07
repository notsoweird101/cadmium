'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { meetsNewPasswordPolicy, newPasswordHint, newPasswordMinimum, readMfaState, type MfaState } from '@/lib/auth-security';
import { supabase } from '@/lib/supabase';
import { AuthenticatorCodeForm } from './authenticator-code-form';
import { useApp } from './providers';
import styles from './account-security.module.css';

type ResetProps = { userId: string; email?: string; updatePasswordAction: (password: string) => Promise<string> };

export function ResetPasswordForm({ userId, email, updatePasswordAction }: ResetProps) {
  const { user, authReady } = useApp();
  const currentUser = user?.id;
  const [state, setState] = useState<MfaState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!authReady || userId !== currentUser) return;
    let active = true;
    readMfaState(supabase()!).then(data => { if (active) setState(data); }).catch(() => {
      if (active) setError('Could not verify the reset session. Please try again.');
    });
    return () => { active = false; };
  }, [attempt, authReady, currentUser, userId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const password = String(form.get('password') ?? '');
    if (!meetsNewPasswordPolicy(password)) { setError(newPasswordHint); return; }
    if (password !== form.get('confirmPassword')) { setError('The passwords do not match.'); return; }
    setBusy(true);
    setError('');
    try {
      const failure = await updatePasswordAction(password);
      if (failure) setError(failure);
    } catch { setError('Could not save the new password. Please try again.'); }
    finally { setBusy(false); }
  }

  if (!authReady) return <p role="status">Checking the reset session…</p>;
  if (userId !== currentUser) return <p role="alert" className="form-error">This reset session is no longer available. Request a new link.</p>;
  if (!state) return error ? <>
    <p role="alert" className="form-error">{error}</p>
    <div className={styles.buttonRow}><button type="button" className="button secondary" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Retry</button></div>
  </> : <p role="status">Checking the reset session…</p>;
  if (state.hasVerifiedFactor && state.level !== 'aal2') return <>
    <h2>Verify with your authenticator</h2>
    <p>Changing your password also requires your authenticator app.</p>
    <AuthenticatorCodeForm factors={state.totp} actionLabel="Verify and continue" onVerified={async () => setState(await readMfaState(supabase()!))} />
  </>;

  return <form className="auth-form" onSubmit={submit} aria-busy={busy}>
    {email && <label>Email address<input type="email" name="username" value={email} autoComplete="username" readOnly /></label>}
    <label>New password<input type="password" name="password" required minLength={newPasswordMinimum} aria-describedby="reset-password-hint" autoComplete="new-password" /></label>
    <p id="reset-password-hint" className={styles.hint}>{newPasswordHint}</p>
    <label>Confirm new password<input type="password" name="confirmPassword" required autoComplete="new-password" /></label>
    {error && <p role="alert" className="form-error">{error}</p>}
    <button type="submit" className="button primary" disabled={busy}>{busy ? 'Saving…' : 'Save new password'}</button>
  </form>;
}
