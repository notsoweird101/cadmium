import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/server';
import { authSignInPath, readAuthCallback, recoverySessionCookie, resetPasswordPath, safeAuthNext } from '@/lib/auth-redirect';

export const dynamic = 'force-dynamic';
const privateHeaders = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };

function callbackOrigin(request: NextRequest) {
  // Next can use a bind address (e.g. 0.0.0.0) in nextUrl. Compare Host to
  // the configured public authority, never to an untrusted forwarded host.
  const host = request.headers.get('host')?.toLowerCase();
  const scheme = request.nextUrl.protocol;
  if (!host || (scheme !== 'https:' && scheme !== 'http:')) return null;
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (site) {
    try {
      const configured = new URL(site);
      if (configured.protocol === 'https:' || (configured.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(configured.hostname))) {
        return host === configured.host && scheme === configured.protocol && !configured.username && !configured.password ? configured.origin : null;
      }
    } catch { /* A misconfigured site is not a trusted redirect target. */ }
    return null;
  }
  // Only loopback development can function without a configured site URL.
  if (process.env.NODE_ENV !== 'development' || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host)) return null;
  try { return new URL(`${scheme}//${host}`).origin; } catch { return null; }
}

// Do not redeem one-time links when mail clients send a HEAD probe.
export function HEAD() {
  return new NextResponse(null, { status: 405, headers: { ...privateHeaders, Allow: 'GET' } });
}

export async function GET(request: NextRequest) {
  const origin = callbackOrigin(request);
  if (!origin) return new NextResponse('This authentication link could not be used.', { status: 400, headers: privateHeaders });

  const query = request.nextUrl.searchParams;
  const next = safeAuthNext(query.getAll('next').length === 1 ? query.get('next') : null);
  const credential = readAuthCallback(query);
  const redirect = (path: string) => NextResponse.redirect(new URL(path, origin), { headers: privateHeaders });
  const failure = () => redirect(authSignInPath(next, {
    failure: true, recovery: query.get('intent') === 'recovery' || credential?.kind === 'email' && credential.type === 'recovery',
  }));
  if (!credential) return failure();

  try {
    const client = await serverSupabase();
    if (!client) return failure();
    const recovery = credential.kind === 'email' && credential.type === 'recovery';
    const result = credential.kind === 'code'
      ? await client.auth.exchangeCodeForSession(credential.code, { flowId: credential.flowId })
      : await client.auth.verifyOtp({ token_hash: credential.hash, type: credential.type });
    if (result.error || !result.data.session) return failure();

    if (recovery || ('redirectType' in result.data && result.data.redirectType === 'recovery')) {
      // This non-authorizing marker only gates the recovery UI. Tie it to the
      // exact verified Auth session, without storing or forwarding any token.
      const { data, error } = await client.auth.getClaims(result.data.session.access_token);
      if (error || typeof data?.claims.session_id !== 'string') return failure();
      const response = redirect(resetPasswordPath);
      response.cookies.set(recoverySessionCookie, data.claims.session_id, {
        httpOnly: true, secure: origin.startsWith('https:'), sameSite: 'lax', path: resetPasswordPath, maxAge: 15 * 60,
      });
      return response;
    }

    const { data, error } = await client.auth.mfa.getAuthenticatorAssuranceLevel(result.data.session.access_token);
    if (error || (data.currentLevel !== 'aal1' && data.currentLevel !== 'aal2') || (data.currentLevel === 'aal1' && data.nextLevel === 'aal2')) {
      return redirect(authSignInPath(next));
    }
    return redirect(next);
  } catch {
    return failure();
  }
}
