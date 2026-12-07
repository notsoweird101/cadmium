import { describe, expect, it } from 'vitest';
import { canManageSecurity, hasRecentAuthMethod, meetsNewPasswordPolicy, type MfaState } from '../../src/lib/auth-security';

describe('Account security policy', () => {
  it('applies the local GoTrue floor to newly set passwords', () => {
    expect(meetsNewPasswordPolicy('A longer 1')).toBe(true);
    expect(meetsNewPasswordPolicy('Aa1short!')).toBe(false);
    expect(meetsNewPasswordPolicy('all lowercase123')).toBe(false);
    expect(meetsNewPasswordPolicy('ALL UPPERCASE123')).toBe(false);
    expect(meetsNewPasswordPolicy('Mixed Case no numbers')).toBe(false);
  });

  it('requires timestamps of the expected provider method for recent verification', () => {
    const now = 2_000_000;
    const totp = ['totp', 'mfa/totp'];
    expect(hasRecentAuthMethod([{ method: 'mfa/totp', timestamp: now - 599 }], totp, now)).toBe(true);
    expect(hasRecentAuthMethod([{ method: 'totp', timestamp: now - 601 }], totp, now)).toBe(false);
    expect(hasRecentAuthMethod([{ method: 'password', timestamp: now }], totp, now)).toBe(false);
    expect(hasRecentAuthMethod([{ method: 'totp', timestamp: now + 61 }], totp, now)).toBe(false);
    expect(hasRecentAuthMethod(['mfa/totp'], totp, now)).toBe(false);
  });

  it('allows first enrollment after confirming email but requires actual TOTP for later changes', () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const state: MfaState = { level: 'aal1', methods: [{ method: 'email/signup', timestamp }], totp: [], pending: [], hasVerifiedFactor: false };
    expect(canManageSecurity(state)).toBe(true);
    expect(canManageSecurity({ ...state, hasVerifiedFactor: true })).toBe(false);
    expect(canManageSecurity({ ...state, hasVerifiedFactor: true, level: 'aal2', methods: [{ method: 'mfa/totp', timestamp }] })).toBe(true);
  });
});
