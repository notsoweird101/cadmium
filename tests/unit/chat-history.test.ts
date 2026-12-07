import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatFailure, readChatHistory, requireChatRpc } from '../../src/lib/chat-api';
import { createChatCipher } from '../../src/lib/chat-crypto';
import type { ChatMessage } from '../../src/lib/chat';
import { refreshChatRange } from '../../src/app/chat/chat-client';

vi.mock('server-only', () => ({}));

const roomId = 'bda311ec-657b-464c-b351-fd3cae96d707';
const authorId = 'da4656be-4bf0-4a00-93d6-49ac4a0c6f17';
const key = `test:${Buffer.alloc(32, 25).toString('base64')}`;
const text = '<img src=x onerror=alert(1)> is text';

function makeMessage(seq: number): ChatMessage {
  return {
    id: `43037d07-2212-44b7-900b-${String(seq).padStart(12, '0')}`,
    seq, authorId, authorName: 'A maker', createdAt: '2026-01-01T00:00:00Z', deleted: false, body: text,
  };
}

afterEach(() => vi.unstubAllEnvs());

describe('chat history boundary', () => {
  it('decrypts 40 rows, uses the extra row only as lookahead, and strips ciphertext from tombstones', () => {
    vi.stubEnv('CADMIUM_DATA_KEYS', key);
    const cipher = createChatCipher();
    const stored = Array.from({ length: 41 }, (_, i) => {
      const row = makeMessage(41 - i);
      return {
        ...row, deleted: row.seq === 35,
        body: cipher.encrypt(row.body!, { roomId, authorId, messageId: row.id }),
        internal: 'not a client field',
      };
    });
    const page = readChatHistory(stored, roomId, null);
    expect(page.messages).toHaveLength(40);
    expect(page.nextBefore).toBe(2);
    expect(page.messages[0]).toEqual(makeMessage(41));
    expect(page.messages.find(m => m.seq === 35)).toMatchObject({ deleted: true, body: null });
    expect(readChatHistory(stored.slice(-1), roomId, page.nextBefore).nextBefore).toBeNull();
    expect(JSON.stringify(page)).not.toContain(stored[0].body);
  });

  it('fails the page closed if a stored envelope cannot be authenticated', async () => {
    vi.stubEnv('CADMIUM_DATA_KEYS', key);
    let failure: unknown;
    try {
      readChatHistory([{ ...makeMessage(1), body: 'v1.test.not-a-real-envelope' }], roomId, null);
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    const response = chatFailure(failure);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ error: 'Chat is temporarily unavailable. Try again shortly.' });
  });

  it.each([401, 403, 404, 409, 429, 503])('maps chat RPC failures to sanitized HTTP %i', async status => {
    const code = status === 503 ? 'PGRST202' : `PT${status}`;
    const internal = { code, message: 'internal database details and ciphertext' };
    let failure: unknown;
    try {
      requireChatRpc(internal);
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    const response = chatFailure(failure);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain('internal database');
  });
});

describe('client history reconciliation', () => {
  it('backfills across multiple new pages and refreshes deletions in the browsed range without dropping the older cursor', async () => {
    const rows = Array.from({ length: 169 }, (_, i) => makeMessage(169 - i));
    rows.find(m => m.seq === 51)!.deleted = true;
    const readPage = vi.fn(async (before: number | null) => {
      const eligible = rows.filter(row => before === null || row.seq < before);
      const messages = eligible.slice(0, 40);
      return { messages, nextBefore: eligible.length > 40 ? messages.at(-1)!.seq : null };
    });
    const history = await refreshChatRange(readPage, 43);
    expect(history.messages.map(m => m.seq)).toEqual(Array.from({ length: 127 }, (_, i) => 169 - i));
    expect(history.messages.find(m => m.seq === 51)?.deleted).toBe(true);
    expect(history.nextBefore).toBe(43);
    expect(readPage.mock.calls.flat()).toEqual([null, 130, 90, 50]);
  });
});
