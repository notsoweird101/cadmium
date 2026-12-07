import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { jsonBody, noStore, session } from './api-access';
import { canonicalChatId, CHAT_PAGE_SIZE, CHAT_REQUEST_LIMIT, CHAT_VIEWER_HEADER } from './chat';
import type { ChatHistory, ChatRoom } from './chat';
import { createChatCipher } from './chat-crypto';

type ChatErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 503;
const safeErrors = {
  400: 'Invalid chat request.',
  401: 'Sign in to use chat.',
  403: 'You do not have access to perform this chat action.',
  404: 'This room or message is no longer available.',
  409: 'This chat action conflicts with an existing message.',
  413: 'This chat request is too large.',
  415: 'Send chat requests as JSON.',
  429: 'Too many chat requests. Try again shortly.',
  503: 'Chat is temporarily unavailable. Try again shortly.',
} satisfies Record<ChatErrorStatus, string>;

export class ChatRequestError extends Error {
  constructor(readonly status: ChatErrorStatus, message: string = safeErrors[status]) { super(message); }
}

export function chatJson<T>(value: T, status = 200) {
  return NextResponse.json(value, { status, headers: noStore });
}

export function chatFailure(error: unknown) {
  const failure = error instanceof ChatRequestError ? error : new ChatRequestError(503);
  return chatJson({ error: failure.message }, failure.status);
}

export function requireChatRpc(error: { code: string } | null) {
  if (!error) return;
  switch (error.code) {
    case 'PT401': throw new ChatRequestError(401);
    case 'PT403': throw new ChatRequestError(403);
    case 'PT404': throw new ChatRequestError(404);
    case 'PT409': throw new ChatRequestError(409);
    case 'PT429': throw new ChatRequestError(429);
    default: throw new ChatRequestError(503);
  }
}

export async function chatSession(request: NextRequest) {
  if (request.method !== 'GET') {
    const siteOrigin = new URL(process.env.NEXT_PUBLIC_SITE_URL || request.url).origin;
    if (request.headers.get('origin') !== siteOrigin) throw new ChatRequestError(403);
  }
  const verified = await session(request).catch((error: unknown) => {
    if (error instanceof Error) {
      if (error.message === 'Sign in required.') throw new ChatRequestError(401);
      if (error.message === 'Account is unavailable.' || error.message === 'Invalid request origin.') {
        throw new ChatRequestError(403);
      }
    }
    throw new ChatRequestError(503);
  });
  const actor = canonicalChatId(verified.user.id);
  if (!actor) throw new ChatRequestError(503);
  const expectedViewer = request.headers.get(CHAT_VIEWER_HEADER);
  if (expectedViewer !== null && canonicalChatId(expectedViewer) !== actor) throw new ChatRequestError(401);
  return { client: verified.client, actor };
}

export async function chatAal2(client: Awaited<ReturnType<typeof chatSession>>['client']) {
  // Only an admin needs global room access. The user-scoped RPC checks the
  // verified JWT and a live AAL2 Auth session, not a client-provided assurance.
  const { data, error } = await client.rpc('cadmium_access');
  requireChatRpc(error);
  return data?.role === 'admin' && data?.adminReady === true;
}

export async function chatWriteBody(request: NextRequest) {
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new ChatRequestError(415);
  }
  if (Number(request.headers.get('content-length')) > CHAT_REQUEST_LIMIT) throw new ChatRequestError(413);
  let input: unknown;
  try {
    input = await jsonBody(request, CHAT_REQUEST_LIMIT);
  } catch (error) {
    if (error instanceof Error && (error.message === 'Request too large.' || ('status' in error && error.status === 413))) {
      throw new ChatRequestError(413);
    }
    throw new ChatRequestError(400);
  }
  const value = record(input);
  const id = canonicalChatId(value?.id);
  if (!id) throw new ChatRequestError(400, 'Choose a valid message ID.');
  return { id, body: value?.body };
}

export function chatRoomId(value: string) {
  const id = canonicalChatId(value);
  if (!id) throw new ChatRequestError(404);
  return id;
}

export function chatBefore(request: NextRequest) {
  const cursors = request.nextUrl.searchParams.getAll('before');
  if (cursors.length === 0) return null;
  const before = Number(cursors[0]);
  if (cursors.length !== 1 || !Number.isSafeInteger(before) || before < 1 || String(before) !== cursors[0]) {
    throw new ChatRequestError(400, 'Invalid chat history cursor.');
  }
  return before;
}

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function readChatRooms(rows: unknown): ChatRoom[] {
  if (!Array.isArray(rows)) throw new ChatRequestError(503);
  return rows.map(value => {
    const row = record(value);
    const id = canonicalChatId(row?.id);
    if (!row || !id || typeof row.name !== 'string' || (row.kind !== 'general' && row.kind !== 'team') || typeof row.canModerate !== 'boolean') {
      throw new ChatRequestError(503);
    }
    return { id, name: row.name, kind: row.kind, canModerate: row.canModerate };
  });
}

export function readChatHistory(rows: unknown, roomId: string, before: number | null): ChatHistory {
  if (!Array.isArray(rows) || rows.length > CHAT_PAGE_SIZE + 1) throw new ChatRequestError(503);
  const cipher = createChatCipher();
  let exclusive = before ?? Infinity;
  const messages = rows.slice(0, CHAT_PAGE_SIZE).map(value => {
    const row = record(value);
    const id = canonicalChatId(row?.id), authorId = canonicalChatId(row?.authorId);
    if (!row || !id || !authorId || typeof row.authorName !== 'string' || typeof row.createdAt !== 'string'
      || typeof row.deleted !== 'boolean' || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1 || row.seq >= exclusive) {
      throw new ChatRequestError(503);
    }
    exclusive = row.seq;
    const body = row.deleted ? null : typeof row.body === 'string'
      ? cipher.decrypt(row.body, { roomId, authorId, messageId: id })
      : undefined;
    if (body === undefined) throw new ChatRequestError(503);
    return { id, authorId, authorName: row.authorName, createdAt: row.createdAt, deleted: row.deleted, seq: row.seq, body };
  });
  return { messages, nextBefore: rows.length > CHAT_PAGE_SIZE ? messages[CHAT_PAGE_SIZE - 1].seq : null };
}
