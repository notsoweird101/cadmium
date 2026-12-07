import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serverSupabase, storageAdmin } from '../../src/lib/server';

vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({ headers: vi.fn(), getAll: vi.fn(), set: vi.fn(), createServerClient: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: mocks.headers,
  cookies: async () => ({ getAll: mocks.getAll, set: mocks.set }),
}));
vi.mock('@supabase/ssr', () => ({ createServerClient: mocks.createServerClient }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'guest-test-key');
});
afterEach(() => vi.unstubAllEnvs());

describe('Supabase server cookie settings', () => {
  it.each([['https', true], ['http', false], ['https, http', false], [null, false]])(
    'matches the browser session behavior for protocol %j', async (proto, secure) => {
      mocks.headers.mockResolvedValue(new Headers(proto ? { 'x-forwarded-proto': proto } : {}));
      await serverSupabase();
      const options = mocks.createServerClient.mock.calls[0][2];
      expect(options.cookieOptions).toEqual({ path: '/', sameSite: 'lax', secure, httpOnly: false });
      const replacement = { ...options.cookieOptions, maxAge: 0 };
      options.cookies.setAll([{ name: 'sb-fixture-auth-token', value: '', options: replacement }]);
      expect(mocks.set).toHaveBeenCalledWith('sb-fixture-auth-token', '', replacement);
    },
  );

  it('does not manufacture an authenticated client when guest/backend config is absent', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', undefined);
    await expect(serverSupabase()).resolves.toBeNull();
    expect(mocks.createServerClient).not.toHaveBeenCalled();
  });

  it('sanitizes a missing storage configuration', () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', undefined);
    expect(() => storageAdmin()).toThrow(/^Service unavailable\.$/);
  });
});
