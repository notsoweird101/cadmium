import { describe, it, expect } from 'vitest';
import { runtimeConfig, validatePublic } from '../../docker/config.mjs';

// Synthetic unsigned JWT-shaped strings test configuration validation only.
// Supabase, not this preflight, is the authority for token signature validity.
const token = (role: string, ref = 'test') => `test.${Buffer.from(JSON.stringify({ role, ref })).toString('base64url')}.test`;
const baked = { NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: token('anon'), NEXT_PUBLIC_SITE_URL: 'https://cad.example.com' };
const runtime = { SUPABASE_SERVICE_ROLE_KEY: token('service_role'), HOSTNAME: '0.0.0.0' };
describe('container configuration contract', () => {
  it('allows public configuration and hydrates runtime defaults', () => {
    expect(validatePublic(baked)).toEqual(baked);
    expect(runtimeConfig(runtime, baked)).toMatchObject({ ...baked, PORT: '3000', ...runtime });
  });
  it.each(Object.keys(baked))('rejects missing build value: %s', key => {
    expect(() => validatePublic({ ...baked, [key]: '' })).toThrow('required');
  });
  it.each(Object.keys(baked))('rejects changing baked value at runtime: %s', key => {
    expect(() => runtimeConfig({ ...runtime, [key]: 'changed' }, baked)).toThrow('differs');
  });
  it.each(['service_role', 'authenticated'])('never bakes a %s JWT as public key', role => {
    expect(() => validatePublic({ ...baked, NEXT_PUBLIC_SUPABASE_ANON_KEY: token(role) })).toThrow('NEVER');
  });
  it.each(['http://cad.example.com', 'https://cad.example.com/path', 'https://user:password@cad.example.com', 'https://cad.example.com/?x=1', 'javascript:alert(1)'])('rejects unsafe canonical URL %s', url => {
    expect(() => validatePublic({ ...baked, NEXT_PUBLIC_SITE_URL: url })).toThrow();
  });
  it('permits loopback HTTP for local smoke testing', () => {
    expect(validatePublic({ ...baked, NEXT_PUBLIC_SITE_URL: 'http://localhost:3000' })).toBeTruthy();
  });
  it('accepts publishable/secret keys', () => {
    expect(runtimeConfig({ SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_example' }, { ...baked, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_example' })).toBeTruthy();
  });
  it('loads a mounted secret, not both env and file', () => {
    expect(runtimeConfig({ SUPABASE_SERVICE_ROLE_KEY_FILE: '/run/secrets/key' }, baked, runtime.SUPABASE_SERVICE_ROLE_KEY + '\n').SUPABASE_SERVICE_ROLE_KEY).toBe(runtime.SUPABASE_SERVICE_ROLE_KEY);
    expect(() => runtimeConfig({ ...runtime, SUPABASE_SERVICE_ROLE_KEY_FILE: '/run/secrets/key' }, baked, 'test')).toThrow('not both');
  });
  it('requires a server-only key and matching JWT project', () => {
    expect(() => runtimeConfig({}, baked)).toThrow('required');
    expect(() => runtimeConfig({ SUPABASE_SERVICE_ROLE_KEY: token('anon') }, baked)).toThrow('server credential');
    expect(() => runtimeConfig({ SUPABASE_SERVICE_ROLE_KEY: token('service_role', 'different') }, baked)).toThrow('different Supabase projects');
  });
  it.each(['80', '65536', 'NaN', '-1', '3000oops'])('rejects invalid PORT %s', PORT => {
    expect(() => runtimeConfig({ ...runtime, PORT }, baked)).toThrow('PORT');
  });
  it('rejects binding an unreachable interface', () => {
    expect(() => runtimeConfig({ ...runtime, HOSTNAME: 'localhost' }, baked)).toThrow('HOSTNAME');
  });
});
