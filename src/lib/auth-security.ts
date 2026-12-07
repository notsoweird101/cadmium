import type { AMREntry, SupabaseClient } from '@supabase/supabase-js';

export const newPasswordMinimum = 10;
export const newPasswordHint = 'Use at least 10 characters, including an uppercase letter, a lowercase letter, and a number.';
export function meetsNewPasswordPolicy(password: string) {
  return Array.from(password).length >= newPasswordMinimum && /[A-Z]/.test(password) && /[a-z]/.test(password) && /[0-9]/.test(password);
}

const recentSeconds = 10 * 60;
export function hasRecentAuthMethod(methods: (AMREntry | string)[], allowed: readonly string[], now = Date.now() / 1000) {
  return methods.some(entry => typeof entry !== 'string' && allowed.includes(entry.method) &&
    entry.timestamp <= now + 60 && entry.timestamp >= now - recentSeconds);
}

export async function readMfaState(client: SupabaseClient) {
  const [assurance, factors] = await Promise.all([
    client.auth.mfa.getAuthenticatorAssuranceLevel(),
    client.auth.mfa.listFactors(),
  ]);
  const level = assurance.data?.currentLevel;
  if (assurance.error || factors.error || (level !== 'aal1' && level !== 'aal2')) throw new Error('Verification unavailable');
  return {
    level,
    methods: assurance.data.currentAuthenticationMethods,
    totp: factors.data.totp,
    pending: factors.data.all.filter(factor => factor.factor_type === 'totp' && factor.status === 'unverified'),
    hasVerifiedFactor: factors.data.all.some(factor => factor.status === 'verified'),
  };
}

export type MfaState = Awaited<ReturnType<typeof readMfaState>>;
export function canManageSecurity(state: MfaState) {
  return state.hasVerifiedFactor
    ? state.level === 'aal2' && hasRecentAuthMethod(state.methods, ['totp', 'mfa/totp'])
    : hasRecentAuthMethod(state.methods, ['password', 'otp', 'magiclink', 'oauth', 'email/signup', 'email/magiclink', 'email/recovery']);
}
