import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const auth = vi.hoisted(() => ({
  exchangeCodeForSession: vi.fn(),
  verifyOtp: vi.fn(),
  getClaims: vi.fn(),
  mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
}));
vi.mock('@/lib/server', () => ({ serverSupabase: async () => ({ auth }) }));
import { GET, HEAD } from '../../src/app/auth/callback/route';

const origin = 'https://cadmium.example';
function request(search: string, host = 'cadmium.example', requestOrigin = origin) {
  return new NextRequest(`${requestOrigin}/auth/callback?${search}`, { headers: { host } });
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', origin);
  vi.resetAllMocks();
  auth.exchangeCodeForSession.mockResolvedValue({ error: null, data: { session: { access_token: 'fixture-access-token' }, redirectType: null } });
  auth.verifyOtp.mockResolvedValue({ error: null, data: { session: { access_token: 'fixture-access-token' } } });
  auth.getClaims.mockResolvedValue({ error: null, data: { claims: { session_id: 'fixture-session-id' } } });
  auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ error: null, data: { currentLevel: 'aal1', nextLevel: 'aal1' } });
});
afterEach(() => vi.unstubAllEnvs());

describe('Auth callback', () => {
  it('does not redeem an auth code for a mismatched host', async () => {
    const forged = await GET(request('code=sample', 'evil.example'));
    const unknown = await GET(request('code=sample', 'evil.example', 'https://evil.example'));
    for (const res of [forged, unknown]) {
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('cache-control')).toContain('no-store');
    }
    expect(auth.exchangeCodeForSession).not.toHaveBeenCalled();
  });

  it('does not consume a one-time link during an email preview probe', () => {
    expect(HEAD().status).toBe(405);
    expect(auth.exchangeCodeForSession).not.toHaveBeenCalled();
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it('uses the known public origin when Next supplies an internal bind address', async () => {
    const res = await GET(request('code=sample&next=%2Fupload', 'cadmium.example', 'https://0.0.0.0:5175'));
    expect(res.headers.get('location')).toBe(`${origin}/upload`);
  });

  it('returns to a safe path without forwarding link credentials or an unverified recovery hint', async () => {
    const res = await GET(request('code=sample&sb_flow_id=flow-id-123&next=%2Fupload&intent=recovery&type=recovery'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${origin}/upload`);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(auth.exchangeCodeForSession).toHaveBeenCalledWith('sample', { flowId: 'flow-id-123' });
  });

  it('routes an enrolled AAL1 user to the authenticator prompt', async () => {
    auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ error: null, data: { currentLevel: 'aal1', nextLevel: 'aal2' } });
    const res = await GET(request('token_hash=sample&type=magiclink&next=%2Fupload'));
    expect(res.headers.get('location')).toBe(`${origin}/sign-in?next=%2Fupload`);
    expect(auth.verifyOtp).toHaveBeenCalledWith({ token_hash: 'sample', type: 'magiclink' });
  });

  it('issues a short server-side recovery marker only after provider verification', async () => {
    const res = await GET(request('token_hash=sample&type=recovery&next=%2F%2Fevil.example'));
    expect(res.headers.get('location')).toBe(`${origin}/auth/reset-password`);
    const cookie = res.headers.get('set-cookie');
    expect(cookie).toContain('cadmium-password-recovery=fixture-session-id');
    expect(cookie).toContain('Path=/auth/reset-password');
    expect(cookie).toContain('Max-Age=900');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).not.toContain('fixture-access-token');
  });

  it('uses a generic same-origin failure path without echoing provider errors', async () => {
    auth.exchangeCodeForSession.mockResolvedValue({ error: new Error('internal provider error'), data: { session: null } });
    const res = await GET(request('code=sample&next=%2F.%252e%2F%2Fevil.example&intent=recovery'));
    expect(res.headers.get('location')).toBe(`${origin}/sign-in?next=%2Fdashboard&mode=recovery&error=link`);
    expect(res.headers.get('cache-control')).toContain('no-store');
  });
});
