import 'server-only';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { canonicalChatId, CHAT_UTF8_LIMIT } from './chat';

type MessageContext = { roomId: string; authorId: string; messageId: string };

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_KID_LENGTH = 32;
const MAX_ENVELOPE_LENGTH = 2 + MAX_KID_LENGTH + 16 + 22 + Math.ceil(CHAT_UTF8_LIMIT * 4 / 3) + 4;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalidConfig(): never {
  throw new Error('Chat encryption keys are not configured correctly.');
}

function readKeys(config: string | undefined) {
  if (!config) invalidConfig();
  const keys = new Map<string, Buffer>();
  for (const entry of config.split(',')) {
    const [kid, encoded, extra] = entry.trim().split(':');
    if (!kid || kid.length > MAX_KID_LENGTH || /[^a-zA-Z0-9_-]/.test(kid) || !encoded || encoded.length !== 44 || extra !== undefined || keys.has(kid)) {
      invalidConfig();
    }
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded) invalidConfig();
    keys.set(kid, key);
  }
  return keys;
}

function aad(kid: string, { roomId, authorId, messageId }: MessageContext) {
  const ids = [roomId, authorId, messageId].map(canonicalChatId);
  if (ids.includes(null)) throw new Error('Invalid chat encryption context.');
  return Buffer.from(JSON.stringify(['cadmium:chat', VERSION, kid, ...ids]), 'utf8');
}

function fromBase64url(encoded: string, size: number | null) {
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.length === 0 || (size !== null && bytes.length !== size) || bytes.toString('base64url') !== encoded) {
    throw new Error('Invalid chat encryption envelope.');
  }
  return bytes;
}

/** The first key writes new messages; every configured key can read its own envelopes. */
export function createChatCipher(config = process.env.CADMIUM_DATA_KEYS) {
  const keys = readKeys(config);
  const primary = keys.entries().next();
  if (primary.done) invalidConfig();
  const [activeKid, activeKey] = primary.value;

  return {
    encrypt(plaintext: string, context: MessageContext): string {
      const size = Buffer.byteLength(plaintext, 'utf8');
      if (size === 0 || size > CHAT_UTF8_LIMIT || /[\uD800-\uDFFF]/u.test(plaintext)) {
        throw new Error('Invalid chat plaintext.');
      }
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, activeKey, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad(activeKid, context));
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return [VERSION, activeKid, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
    },

    decrypt(envelope: string, context: MessageContext): string {
      if (envelope.length > MAX_ENVELOPE_LENGTH) throw new Error('Invalid chat encryption envelope.');
      const [version, kid, nonce, tag, ciphertext, extra] = envelope.split('.');
      if (version !== VERSION || !kid || !nonce || !tag || !ciphertext || extra !== undefined) {
        throw new Error('Invalid chat encryption envelope.');
      }
      const key = keys.get(kid);
      if (!key) throw new Error('Unknown chat encryption key.');
      const encrypted = fromBase64url(ciphertext, null);
      if (encrypted.length > CHAT_UTF8_LIMIT) throw new Error('Invalid chat encryption envelope.');
      const decipher = createDecipheriv(ALGORITHM, key, fromBase64url(nonce, IV_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(kid, context));
      decipher.setAuthTag(fromBase64url(tag, TAG_BYTES));
      return utf8.decode(Buffer.concat([decipher.update(encrypted), decipher.final()]));
    },
  };
}
