import { CHAT_VIEWER_HEADER } from '@/lib/chat';
import type { ChatHistory, ChatMessage, ChatRemove, ChatSend } from '@/lib/chat';

export class ChatHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function isChatAccessError(error: unknown) {
  return error instanceof ChatHttpError && [401, 403, 404].includes(error.status);
}

export function chatErrorMessage(error: unknown) {
  return error instanceof ChatHttpError ? error.message : 'Could not reach chat. Check your connection and try again.';
}

export async function chatRequest<T>(path: string, viewerId: string, scope: AbortSignal,
  write?: { method: 'POST'; body: ChatSend } | { method: 'DELETE'; body: ChatRemove }): Promise<T> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  if (scope.aborted) cancel();
  else scope.addEventListener('abort', cancel, { once: true });
  const timeout = window.setTimeout(cancel, 12_000);
  try {
    const response = await fetch(path, {
      method: write?.method ?? 'GET',
      headers: { [CHAT_VIEWER_HEADER]: viewerId, ...(write ? { 'Content-Type': 'application/json' } : {}) },
      body: write ? JSON.stringify(write.body) : undefined,
      signal: abort.signal, cache: 'no-store', redirect: 'error',
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ChatHttpError(response.status, typeof data?.error === 'string' ? data.error : 'Chat request failed.');
    }
    return await response.json();
  } finally {
    window.clearTimeout(timeout);
    scope.removeEventListener('abort', cancel);
  }
}

/** Refresh the full browsed range, including tombstones and messages missed during a disconnect. */
export async function refreshChatRange(readPage: (before: number | null) => Promise<ChatHistory>, floor?: number): Promise<ChatHistory> {
  const first = await readPage(null);
  if (floor === undefined || first.nextBefore === null || first.nextBefore <= floor) return first;
  const messages: ChatMessage[] = [...first.messages];
  let nextBefore: number | null = first.nextBefore;
  while (nextBefore !== null && nextBefore > floor) {
    const page = await readPage(nextBefore);
    const keep = page.messages.filter(message => message.seq >= floor);
    messages.push(...keep);
    // The last retained row is the next exclusive cursor if we crossed the browsed range mid-page.
    nextBefore = keep.length < page.messages.length ? messages.at(-1)!.seq : page.nextBefore;
    if (keep.length < page.messages.length) break;
  }
  return { messages, nextBefore };
}
