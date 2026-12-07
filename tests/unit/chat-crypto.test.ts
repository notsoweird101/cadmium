import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_UTF8_LIMIT, inspectChatText } from '../../src/lib/chat';
import { createChatCipher } from '../../src/lib/chat-crypto';

vi.mock('server-only', () => ({}));

const oldKey = Buffer.alloc(32, 3).toString('base64');
const newKey = Buffer.alloc(32, 19).toString('base64');
const context = {
  roomId: 'bda311ec-657b-464c-b351-fd3cae96d707',
  authorId: 'da4656be-4bf0-4a00-93d6-49ac4a0c6f17',
  messageId: 'c20d880c-044a-4467-b193-6eb520d74fdc',
};
const substitute = 'ed968e94-f18b-4bc2-860d-9e18b496afe2';
const replace = (envelope: string, index: number, value: string) => {
  const parts = envelope.split('.');
  parts[index] = value;
  return parts.join('.');
};

afterEach(() => vi.unstubAllEnvs());

describe('server chat encryption', () => {
  it('round-trips Unicode text and uses a fresh 96-bit nonce and 128-bit tag', () => {
    const cipher = createChatCipher(`active:${oldKey}`);
    const text = 'A tolerance of 5 μm 🛠️\nनमस्ते';
    const encrypted = cipher.encrypt(text, context);
    const [version, keyId, nonce, tag] = encrypted.split('.');
    expect([version, keyId]).toEqual(['v1', 'active']);
    expect(Buffer.from(nonce, 'base64url')).toHaveLength(12);
    expect(Buffer.from(tag, 'base64url')).toHaveLength(16);
    expect(cipher.encrypt(text, context).split('.')[2]).not.toBe(nonce);
    expect(encrypted).not.toContain(text);
    expect(cipher.decrypt(encrypted, context)).toBe(text);
  });

  it.each(['roomId', 'authorId', 'messageId'] as const)('binds ciphertext to %s', key => {
    const cipher = createChatCipher(`active:${oldKey}`);
    const envelope = cipher.encrypt('Torque', context);
    expect(() => cipher.decrypt(envelope, { ...context, [key]: substitute })).toThrow();
    expect(cipher.decrypt(envelope, { ...context, [key]: context[key].toUpperCase() })).toBe('Torque');
  });

  it.each([2, 3, 4])('rejects a changed encoded field %i', field => {
    const cipher = createChatCipher(`active:${oldKey}`);
    const envelope = cipher.encrypt('Torque', context), raw = envelope.split('.')[field];
    expect(() => cipher.decrypt(replace(envelope, field, (raw[0] === 'A' ? 'B' : 'A') + raw.slice(1)), context)).toThrow();
  });

  it('rejects malformed, noncanonical, and mismatched version or key envelopes', () => {
    // Using the same key material proves the key ID itself is authenticated.
    const cipher = createChatCipher(`active:${oldKey},alias:${oldKey}`);
    const envelope = cipher.encrypt('Torque', context);
    const nonce = envelope.split('.')[2];
    for (const invalid of [
      '', `${envelope}.x`, replace(envelope, 0, 'v2'), replace(envelope, 1, 'alias'),
      replace(envelope, 1, 'unknown'), replace(envelope, 2, `${nonce}==`), replace(envelope, 2, 'AA'),
      replace(envelope, 4, '_'.repeat(CHAT_UTF8_LIMIT * 2)),
    ]) expect(() => cipher.decrypt(invalid, context)).toThrow();
  });

  it('uses the environment by default and fails closed without a keyring', () => {
    vi.stubEnv('CADMIUM_DATA_KEYS', undefined);
    expect(() => createChatCipher()).toThrow();
    vi.stubEnv('CADMIUM_DATA_KEYS', `default:${newKey}`);
    const cipher = createChatCipher();
    const envelope = cipher.encrypt('Default key', context);
    expect(envelope).toMatch(/^v1\.default\./);
    expect(cipher.decrypt(envelope, context)).toBe('Default key');
  });

  it.each([
    '', `a:${oldKey},`, `a:${oldKey},a:${newKey}`, `a:${oldKey},bad:zz`,
    `a:${oldKey.slice(0, -1)}`, `a:${Buffer.alloc(31).toString('base64')}`, `bad.id:${oldKey}`,
  ])('rejects malformed config %# instead of skipping entries', config => {
    expect(() => createChatCipher(config)).toThrow();
  });

  it('writes only with the first key while permitting decryption with retained keys', () => {
    const legacy = createChatCipher(`old:${oldKey}`);
    const rotated = createChatCipher(`new:${newKey},old:${oldKey}`);
    const newOnly = createChatCipher(`new:${newKey}`);
    const oldEnvelope = legacy.encrypt('Old message', context);
    const newEnvelope = rotated.encrypt('New message', context);
    expect(newEnvelope).toMatch(/^v1\.new\./);
    expect(rotated.decrypt(oldEnvelope, context)).toBe('Old message');
    expect(newOnly.decrypt(newEnvelope, context)).toBe('New message');
    expect(() => legacy.decrypt(newEnvelope, context)).toThrow();
    expect(() => newOnly.decrypt(oldEnvelope, context)).toThrow();
  });

  it('enforces plaintext byte limits and rejects unpaired surrogates', () => {
    const cipher = createChatCipher(`active:${oldKey}`);
    const atLimit = '🚀'.repeat(CHAT_UTF8_LIMIT / 4);
    expect(cipher.decrypt(cipher.encrypt(atLimit, context), context)).toBe(atLimit);
    for (const invalid of [`${atLimit}a`, '', '\uD800']) expect(() => cipher.encrypt(invalid, context)).toThrow();
  });
});

describe('shared chat text validation', () => {
  it('counts visible graphemes, and bounds Unicode and JSON-escaped bytes', () => {
    expect(inspectChatText('e\u0301'.repeat(2000))).toMatchObject({ count: 2000, issue: null });
    expect(inspectChatText('🚀'.repeat(2000))).toMatchObject({ count: 2000, issue: null });
    expect(inspectChatText('e\u0301'.repeat(2001)).issue).toBe('limit');
    expect(inspectChatText('a' + '\u0301'.repeat(4000))).toMatchObject({ count: 1, issue: 'limit' });
    expect(inspectChatText('"'.repeat(1000) + 'a' + '\u0301'.repeat(3400)).issue).toBe('limit');
  });

  it('rejects blank, invalid, or invisible-only content and normalizes line endings', () => {
    expect(inspectChatText(' \t\u200d ').issue).toBe('empty');
    expect(inspectChatText('bad\u0000').issue).toBe('invalid');
    expect(inspectChatText('bad\uD800').issue).toBe('invalid');
    expect(inspectChatText(' One\r\nTwo\rThree ')).toMatchObject({ body: 'One\nTwo\nThree', issue: null });
  });
});
