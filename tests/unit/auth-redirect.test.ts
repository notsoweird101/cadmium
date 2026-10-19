import { describe, it, expect } from 'vitest';
import { safeAuthNext } from '../../src/lib/auth-redirect';
describe('Safe authentication return paths', () => {
  it('preserves the requested upload/model destination', () => {
    expect(safeAuthNext('/upload')).toBe('/upload');
    expect(safeAuthNext('/model/part?view=top#details')).toBe('/model/part?view=top#details');
  });
  it.each([null, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/\nevil', '/sign-in', '/auth/callback'])('rejects unsafe or looping destination %s', value => {
    expect(safeAuthNext(value)).toBe('/dashboard');
  });
});