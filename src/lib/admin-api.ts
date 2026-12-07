import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { ApiRequestError, assertWriteOrigin, jsonBody, noStore, session, uuid } from './api-access';
import { ADMIN_MAX_OFFSET, ADMIN_PAGE_SIZE, ADMIN_VIEWER_HEADER, isCadmiumRole, validAdminText } from './admin';
import type { AdminCommand, AdminMembersPage, AdminRoom, CadmiumAccess } from './admin';

const messages = {
  400: 'Invalid administration request.',
  401: 'Sign in with an active CADmium account.',
  403: 'An administrator session verified with MFA is required.',
  404: 'The selected member or room is no longer available.',
  409: 'The change could not be completed. Check the selection and try again.',
  413: 'This administration request is too large.',
  415: 'Send administration changes as JSON.',
  503: 'Administration is temporarily unavailable. Try again shortly.',
} as const;
type ErrorStatus = keyof typeof messages;
export class AdminRequestError extends Error {
  constructor(readonly status: ErrorStatus, message: string = messages[status]) { super(message); }
}

export function adminJson(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: noStore });
}

export function adminFailure(error: unknown) {
  const failure = error instanceof AdminRequestError ? error : fromSharedError(error);
  return adminJson({ error: failure.message }, failure.status);
}

function fromSharedError(error: unknown) {
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case 'signIn': return new AdminRequestError(401);
      case 'accountUnavailable': return new AdminRequestError(403, 'This CADmium account is unavailable.');
      case 'invalidOrigin': return new AdminRequestError(403, 'Request origin could not be verified.');
      case 'unsupportedMediaType': return new AdminRequestError(415);
      case 'tooLarge': return new AdminRequestError(413);
      case 'invalidJson': return new AdminRequestError(400, 'Send a valid JSON administration request.');
      case 'invalidLength': return new AdminRequestError(400);
    }
  }
  return new AdminRequestError(503);
}

export async function adminSession(request: NextRequest) {
  const verified = await session(request);
  const viewerId = verified.user.id.toLowerCase();
  // Optional for other consumers (e.g. header). This protects the console from a
  // stale tab acting after an account switch; it never grants authorization.
  const expected = request.headers.get(ADMIN_VIEWER_HEADER);
  if (expected !== null && expected.toLowerCase() !== viewerId) throw new AdminRequestError(401);
  return { client: verified.client, viewerId };
}

export function requireAdminRpc(error: { code: string; message: string } | null, operation?: AdminCommand['action']) {
  if (!error) return;
  switch (error.code) {
    case 'PT401':
    case 'PGRST301': throw new AdminRequestError(401);
    case 'PT403': throw new AdminRequestError(403);
    case 'PT404': throw new AdminRequestError(404);
    case 'PT409': {
      if (!operation) throw new AdminRequestError(503);
      // PT409 is shared by conflicts and other database failures. Only exact,
      // operation-scoped matches select our fixed, user-facing error copy.
      if (operation === 'create-room' && error.message === 'That room name is unavailable.') {
        throw new AdminRequestError(409, 'That room name is already in use. Choose another name.');
      }
      if (operation === 'set-role' && error.message === 'At least one active administrator is required.') {
        throw new AdminRequestError(409, 'Keep at least one active administrator.');
      }
      if (operation === 'set-role' && error.message === 'You cannot change your own administrator role.') {
        throw new AdminRequestError(409, 'You cannot change your own role.');
      }
      if (operation === 'set-membership' && error.message === 'General room access is automatic.') {
        throw new AdminRequestError(409, 'General room access is automatic. Choose a private team room.');
      }
      throw new AdminRequestError(409);
    }
    default: throw new AdminRequestError(503);
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function readAdminAccess(data: unknown): CadmiumAccess {
  const value = record(data);
  if (!value || !isCadmiumRole(value.role) || typeof value.adminReady !== 'boolean' || (value.adminReady && value.role !== 'admin')) {
    throw new AdminRequestError(503);
  }
  return { role: value.role, adminReady: value.adminReady };
}

export function adminReadQuery(params: URLSearchParams) {
  for (const key of params.keys()) {
    if (!['view', 'q', 'offset'].includes(key) || params.getAll(key).length !== 1) throw new AdminRequestError(400);
  }
  const view = params.get('view') ?? 'members';
  if (view === 'rooms' && !params.has('q') && !params.has('offset')) return { view } as const;
  if (view !== 'members') throw new AdminRequestError(400);
  const query = params.get('q') ?? '';
  const offset = params.get('offset') ?? '0';
  if (!validAdminText(query)) throw new AdminRequestError(400, 'Enter a search of up to 80 characters without control characters.');
  if (!/^(0|[1-9][0-9]{0,4})$/.test(offset) || Number(offset) > ADMIN_MAX_OFFSET) {
    throw new AdminRequestError(400, 'Choose a valid member page.');
  }
  return { view, query: query.trim().replace(/^@/, ''), offset: Number(offset) } as const;
}

export function readAdminMembers(data: unknown, offset: number): AdminMembersPage {
  if (!Array.isArray(data) || data.length > ADMIN_PAGE_SIZE) throw new AdminRequestError(503);
  const members = data.map(row => {
    const value = record(row);
    if (!value || !uuid(value.id) || typeof value.username !== 'string' || (value.handle !== null && typeof value.handle !== 'string') || !isCadmiumRole(value.role)) {
      throw new AdminRequestError(503);
    }
    return { id: value.id.toLowerCase(), username: value.username, handle: value.handle, role: value.role };
  });
  const next = offset + ADMIN_PAGE_SIZE;
  return { members, offset, nextOffset: members.length === ADMIN_PAGE_SIZE && next <= ADMIN_MAX_OFFSET ? next : null };
}

export function readCreatedRoom(data: unknown): AdminRoom {
  const value = record(data);
  if (!value || value.kind !== 'team' || !uuid(value.id) || typeof value.name !== 'string') throw new AdminRequestError(503);
  return { id: value.id.toLowerCase(), name: value.name, kind: 'team' };
}

export function readAdminRooms(data: unknown): AdminRoom[] {
  if (!Array.isArray(data)) throw new AdminRequestError(503);
  const rooms: AdminRoom[] = [];
  let adminReady = false;
  for (const row of data) {
    const value = record(row);
    if (!value || typeof value.canModerate !== 'boolean') throw new AdminRequestError(503);
    // General is always present for an active user; SQL grants moderation of
    // General only to live AAL2 admins, in the same snapshot as the room list.
    if (value.kind === 'general') adminReady ||= value.canModerate;
    else rooms.push(readCreatedRoom(value));
  }
  if (!adminReady) throw new AdminRequestError(403);
  return rooms;
}

export function requireAdminWriteSuccess(data: unknown) {
  if (record(data)?.ok !== true) throw new AdminRequestError(503);
}

export async function readAdminCommand(request: NextRequest): Promise<AdminCommand> {
  // Admin writes require an explicit origin even when there is no cookie.
  if (!request.headers.has('origin')) throw new AdminRequestError(403, 'Request origin could not be verified.');
  assertWriteOrigin(request);
  const value = record(await jsonBody(request, 2048));
  if (!value) throw new AdminRequestError(400);
  const keys = Object.keys(value).length;
  if (value.action === 'set-role' && keys === 3 && uuid(value.userId) && isCadmiumRole(value.role)) {
    return { action: value.action, userId: value.userId.toLowerCase(), role: value.role };
  }
  if (value.action === 'create-room' && keys === 2) {
    if (typeof value.name !== 'string' || !validAdminText(value.name) || !value.name.trim()) {
      throw new AdminRequestError(400, 'Enter a room name between 1 and 80 characters without control characters.');
    }
    return { action: value.action, name: value.name.trim() };
  }
  if (value.action === 'set-membership' && keys === 4 && uuid(value.roomId) && uuid(value.userId) && typeof value.enabled === 'boolean') {
    return { action: value.action, roomId: value.roomId.toLowerCase(), userId: value.userId.toLowerCase(), enabled: value.enabled };
  }
  throw new AdminRequestError(400);
}
