import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Brand } from '@/components/brand';
import { ResetPasswordForm } from '@/components/reset-password-form';
import styles from '@/components/account-security.module.css';
import { authSignInPath, recoverySessionCookie, resetPasswordPath } from '@/lib/auth-redirect';
import { meetsNewPasswordPolicy, newPasswordHint } from '@/lib/auth-security';
import { serverSupabase } from '@/lib/server';

export const metadata = { title: 'Reset your password', referrer: 'no-referrer' as const };
export const dynamic = 'force-dynamic';

async function getRecoverySession() {
  const jar = await cookies();
  const marker = jar.get(recoverySessionCookie)?.value;
  if (!marker) return null;
  try {
    const client = await serverSupabase();
    if (!client) return null;
    const { data, error } = await client.auth.getClaims();
    const claims = data?.claims;
    return !error && claims && claims.session_id === marker ? { client, claims, jar } : null;
  } catch { return null; }
}

async function updateRecoveredPassword(password: string) {
  'use server';
  if (typeof password !== 'string' || !meetsNewPasswordPolicy(password)) return newPasswordHint;
  const recovery = await getRecoverySession();
  if (!recovery) return 'This reset session has expired. Request a new reset link.';
  try {
    const factors = await recovery.client.auth.mfa.listFactors();
    if (factors.error) return 'Could not verify this session. Please try again.';
    if (factors.data.all.some(factor => factor.status === 'verified') && recovery.claims.aal !== 'aal2') {
      return 'Verify your identity with your authenticator app before saving a new password.';
    }
    const { error } = await recovery.client.auth.updateUser({ password });
    if (error) return 'Could not save the new password. Try another password or request a fresh reset link.';
  } catch { return 'Could not save the new password. Please try again.'; }
  recovery.jar.delete({ name: recoverySessionCookie, path: resetPasswordPath });
  redirect('/settings/security?password=updated');
}

export default async function ResetPasswordPage() {
  const recovery = await getRecoverySession();
  const requestLink = authSignInPath('/dashboard', { recovery: true });
  return <main className={`${styles.page} ${styles.forms}`}>
    <div className={styles.intro}><Brand /><h1>Reset your password</h1></div>
    <section className={styles.card} aria-label="Password recovery">
      {recovery ? <ResetPasswordForm userId={recovery.claims.sub} email={recovery.claims.email} updatePasswordAction={updateRecoveredPassword} /> : <>
        <p role="alert" className="form-error">This reset link is missing or has expired. Request a new link and open it in this browser.</p>
        <div className={styles.buttonRow}><Link className="button primary" href={requestLink}>Request a new reset link</Link></div>
      </>}
    </section>
    {recovery && <Link className={`text-button ${styles.back}`} href={requestLink}>Request a different reset link</Link>}
  </main>;
}
