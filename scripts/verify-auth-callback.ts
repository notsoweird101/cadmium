import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

// Explicit live test of the app's server callback, without sending mail.
// Uses a one-time generated token; token URLs and session cookies are never logged.
async function main() {
  if (!process.argv.includes('--run-live')) throw new Error('Pass --run-live');
  const base = process.env.VERIFY_BASE_URL ?? 'http://localhost:5176';
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
  const email = `cadmium-callback-${Date.now()}-${randomBytes(3).toString('hex')}@example.com`;
  const created = await admin.auth.admin.createUser({ email, password: randomBytes(24).toString('base64url'), email_confirm: true, user_metadata: { username: 'CADmium callback verification' } });
  if (created.error || !created.data.user) throw new Error('Temporary callback account creation failed');
  const checks: { name: string; passed: boolean }[] = [];
  const check = (name: string, passed: boolean) => { checks.push({ name, passed }); console.log(`${passed ? 'PASS' : 'FAIL'} ${name}`); if (!passed) throw new Error(name); };
  try {
    const signed = await admin.auth.admin.generateLink({ type: 'magiclink', email });
    if (signed.error) throw new Error('Could not generate test token');
    const callback = new URL('/auth/callback', base);
    callback.searchParams.set('token_hash', signed.data.properties.hashed_token);
    callback.searchParams.set('type','magiclink'); callback.searchParams.set('next','/upload');
    const response = await fetch(callback, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
    check('App callback redirects to original destination', response.status === 307 && response.headers.get('location') === base + '/upload');
    const cookies = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    check('App callback sets session cookies', cookies.includes('auth-token'));
    const authorized = await fetch(base + '/api/uploads', { method: 'POST', headers: { Cookie: cookies, Origin: new URL(base).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reserve', filename: 'callback.stl', size: 100 }), signal: AbortSignal.timeout(30000) });
    check('Callback session authenticates upload API', authorized.status === 200);
    const replay = await fetch(callback, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
    check('Used token cannot be replayed', new URL(replay.headers.get('location')!).pathname === '/sign-in');
    const malicious = await fetch(base + '/auth/callback?next=https%3A%2F%2Fevil.example', { redirect: 'manual', signal: AbortSignal.timeout(30000) });
    check('Callback rejects external return paths', new URL(malicious.headers.get('location')!).origin === new URL(base).origin);
  } finally {
    const removed = await admin.auth.admin.deleteUser(created.data.user.id);
    checks.push({ name: 'Temporary callback account cleanup', passed: !removed.error });
    await mkdir('artifacts/verification', { recursive: true });
    await writeFile('artifacts/verification/auth-callback.json', JSON.stringify({ checkedAt: new Date().toISOString(), complete: checks.length === 6 && checks.every(c => c.passed), checks }, null, 2));
  }
}
main().catch(e => { console.error('Callback verification failed:', e instanceof Error ? e.message.replace(/https?:\/\/\S+/g,'[URL]') : 'unknown error'); process.exitCode = 1; });
