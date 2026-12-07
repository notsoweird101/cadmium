'use client';

import { useId, useRef, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { supabase } from '@/lib/supabase';

type CodeFormProps = {
  factors: { id: string; friendly_name?: string }[];
  actionLabel: string;
  onVerified: () => void | Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  disabled?: boolean;
};

export function AuthenticatorCodeForm({ factors, actionLabel, onVerified, onBusyChange, disabled }: CodeFormProps) {
  const hint = useId();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    const form = new FormData(event.currentTarget);
    const factorId = factors.length === 1 ? factors[0].id : form.get('authenticator');
    const code = form.get('code');
    const client = supabase();
    if (!client || typeof factorId !== 'string' || !factors.some(factor => factor.id === factorId) || typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return;

    setBusy(true);
    onBusyChange?.(true);
    setError('');
    try {
      const result = await client.auth.mfa.challengeAndVerify({ factorId, code });
      if (result.error) throw result.error;
    } catch {
      setError('That code could not be verified. Wait for a new code and try again.');
      if (input.current) input.current.value = '';
      setBusy(false);
      onBusyChange?.(false);
      requestAnimationFrame(() => input.current?.focus());
      return;
    }
    if (input.current) input.current.value = '';
    try { await onVerified(); }
    catch { setError('The code was accepted, but the session could not be refreshed. Reload and try again.'); }
    finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  if (!factors.length) return <p role="alert" className="form-error">No supported authenticator is available. Use a previously configured authenticator app or contact support.</p>;
  return <form className="auth-form" onSubmit={submit} aria-busy={busy}>
    {factors.length > 1 && <label>Authenticator<select name="authenticator" disabled={busy || disabled}>
      {factors.map((factor, index) => <option value={factor.id} key={factor.id}>{factor.friendly_name || `Authenticator ${index + 1}`}</option>)}
    </select></label>}
    <label>Authenticator code<input ref={input} name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required disabled={busy || disabled} aria-describedby={hint} /></label>
    <p id={hint}>Enter the six-digit code shown in your authenticator app.</p>
    {error && <p role="alert" className="form-error">{error}</p>}
    <button type="submit" className="button primary" disabled={busy || disabled}>
      {busy && <Loader2 size={16} className="spin" aria-hidden="true" />}{actionLabel}
    </button>
  </form>;
}
