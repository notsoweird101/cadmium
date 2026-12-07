import { describe, it, expect } from 'vitest';
import { authCallbackUrl, readAuthCallback, safeAuthNext } from '../../src/lib/auth-redirect';

describe('Safe authentication return paths', () => {
  it('preserves the requested upload/model destination', () => {
    expect(safeAuthNext('/upload')).toBe('/upload');
    expect(safeAuthNext('/model/part?view=top#details')).toBe('/model/part?view=top#details');
    expect(safeAuthNext('/settings/security?next=%2Fadmin')).toBe('/settings/security?next=%2Fadmin');
  });
  it.each([
    null, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/\nevil', '/.%2e//evil.example',
    '/%2F%2Fevil.example', '/%5cevil.example', '/%00evil', '/sign-in', '/sign-in/', '/%73ign-in',
    '/auth', '/auth/callback', '/auth%2Fcallback', '/one/../auth/reset-password',
  ])('rejects unsafe or looping destination %s', value => {
    expect(safeAuthNext(value)).toBe('/dashboard');
  });

  it('uses the browser origin for a recovery redirect and sanitizes its return path', () => {
    const url = new URL(authCallbackUrl('https://app.example', '//evil.example', true));
    expect(url.origin).toBe('https://app.example');
    expect(url.pathname).toBe('/auth/callback');
    expect(Object.fromEntries(url.searchParams)).toEqual({ next: '/dashboard', intent: 'recovery' });
  });
});

describe('Supabase callback credentials', () => {
  it('forwards the optional PKCE flow ID without trusting the recovery hint', () => {
    expect(readAuthCallback(new URLSearchParams('code=auth-code&sb_flow_id=valid-flow-id&intent=recovery')))
      .toEqual({ kind: 'code', code: 'auth-code', flowId: 'valid-flow-id' });
  });
  it.each(['signup', 'email', 'magiclink', 'recovery'])('accepts a provider token hash for %s', type => {
    expect(readAuthCallback(new URLSearchParams(`token_hash=abc_123&type=${type}`))).toEqual({ kind: 'email', hash: 'abc_123', type });
  });
  it.each([
    '', 'error=access_denied&code=a', 'error_description=internal&token_hash=b&type=email',
    'code=a&token_hash=b&type=email', 'code=a&code=b', 'code=%00', 'code=a&sb_flow_id=%2Fwrong',
    'token_hash=b', 'token_hash=b&type=recovery&type=email', 'token_hash=b&type=email_change',
    'access_token=raw&code=a', 'refresh_token=raw&token_hash=b&type=email',
  ])('rejects ambiguous or unsupported credentials: %s', query => {
    expect(readAuthCallback(new URLSearchParams(query))).toBeNull();
  });
});
