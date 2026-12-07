export type ChatRoom = {
  id: string;
  name: string;
  kind: 'general' | 'team';
  canModerate: boolean;
};

export type ChatMessage = {
  id: string;
  seq: number;
  authorId: string;
  authorName: string;
  createdAt: string;
  deleted: boolean;
  body: string | null;
};

export type ChatRooms = { rooms: ChatRoom[] };
/** Messages are newest first; nextBefore is exclusive. */
export type ChatHistory = { messages: ChatMessage[]; nextBefore: number | null };
export type ChatSend = { id: string; body: string };
export type ChatRemove = { id: string };

export const CHAT_PAGE_SIZE = 40;
export const CHAT_VISIBLE_LIMIT = 2000;
export const CHAT_UTF8_LIMIT = 8000;
export const CHAT_REQUEST_LIMIT = 8192;
// A session precondition, never an authorization or actor input.
export const CHAT_VIEWER_HEADER = 'x-cadmium-chat-viewer';

export function canonicalChatId(value: unknown): string | null {
  return typeof value === 'string' && value.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const encoder = new TextEncoder();
const disallowed = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uD800-\uDFFF]/u;
const sizingId = '0'.repeat(36);

export function inspectChatText(value: string) {
  const body = value.replace(/\r\n?/g, '\n').trim();
  let count = 0;
  // Old browsers may conservatively count code points; Node always checks graphemes.
  for (const _ of segmenter?.segment(body) ?? body) {
    if (++count > CHAT_VISIBLE_LIMIT) break;
  }
  const issue = disallowed.test(value) ? 'invalid'
    : !/[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(body) ? 'empty'
    : count > CHAT_VISIBLE_LIMIT || encoder.encode(body).byteLength > CHAT_UTF8_LIMIT
      || encoder.encode(JSON.stringify({ id: sizingId, body })).byteLength > CHAT_REQUEST_LIMIT ? 'limit'
    : null;
  return { body, count, issue } as const;
}
