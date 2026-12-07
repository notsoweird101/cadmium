export type ModelNotification = {
  id: number;
  kind: 'upload_ready' | 'following_posted';
  modelId: string;
  modelTitle: string;
  version: number;
  versionId: string | null;
  authorName: string;
  createdAt: string;
  readAt: string | null;
};

export type InboxPage = {
  items: ModelNotification[];
  unread: number;
  followingEnabled: boolean;
  nextBefore: number | null;
};

export const INBOX_VIEWER_HEADER = 'x-cadmium-inbox-viewer';
export const INBOX_INVALIDATE = 'cadmium:inbox-invalidate';
export function isNotificationId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function inboxCursor(input: string | null) {
  if (input === null) return null;
  const value = Number(input);
  return isNotificationId(value) && String(value) === input ? value : undefined;
}

export function inboxIds(input: unknown) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 30 || !input.every(isNotificationId)) return null;
  return [...new Set<number>(input)];
}

export function invalidateInbox() { window.dispatchEvent(new Event(INBOX_INVALIDATE)); }
