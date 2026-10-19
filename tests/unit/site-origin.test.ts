import { afterEach, describe, expect, it, vi } from 'vitest';
import { siteOrigin } from '../../src/lib/site-origin';

afterEach(() => vi.unstubAllEnvs());
describe('canonical origin behind a reverse proxy', () => {
  it('prefers external HTTPS over internal Node host/port', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://cad.example.com');
    expect(siteOrigin('http://web:3000/auth/callback?code=private')).toBe('https://cad.example.com');
  });
  it('preserves existing Vercel configuration', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://cadmium-exoticmushboom101.vercel.app');
    expect(siteOrigin('http://localhost:3000/auth/callback')).toBe('https://cadmium-exoticmushboom101.vercel.app');
  });
  it('allows the prior request-origin fallback for unconfigured development', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    expect(siteOrigin('http://localhost:5175/auth/callback?code=private')).toBe('http://localhost:5175');
  });
  it.each(['https://cad.example.com/path', 'https://cad.example.com/?next=unsafe', 'https://user:secret@cad.example.com', 'javascript:alert(1)'])('rejects invalid configured origin %s', value => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', value);
    expect(() => siteOrigin('http://web:3000/auth/callback')).toThrow();
  });
});
