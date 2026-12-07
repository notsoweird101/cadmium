import { NextResponse, type NextRequest } from 'next/server';
import { ApiRequestError, apiFailure, jsonBody, noStore, session } from '@/lib/api-access';
import { INBOX_VIEWER_HEADER, inboxCursor, inboxIds } from '@/lib/notifications';

export const dynamic = 'force-dynamic';
const send = (body: object, status = 200) => NextResponse.json(body, { status, headers: noStore });

async function inboxSession(request: NextRequest) {
  const verified = await session(request);
  // A tab with stale UI must not accidentally read or mutate a different
  // account after another tab changed the shared browser session cookies.
  const expected = request.headers.get(INBOX_VIEWER_HEADER);
  if (expected !== null && expected !== verified.user.id) throw new ApiRequestError('signIn');
  return verified.client;
}

function requireResult(error: { code: string } | null) {
  if (!error) return;
  if (error.code === 'PT401') throw new ApiRequestError('signIn');
  throw new ApiRequestError('unavailable');
}

export async function GET(request: NextRequest) {
  try {
    const client = await inboxSession(request);
    const cursors = request.nextUrl.searchParams.getAll('before');
    const before = inboxCursor(cursors[0] ?? null);
    if (cursors.length > 1 || before === undefined) return send({ error: 'Invalid inbox cursor.' }, 400);
    const { data, error } = await client.rpc('cadmium_list_notifications', { p_before: before });
    requireResult(error);
    return send(data);
  } catch (error) { return apiFailure(error); }
}

export async function PATCH(request: NextRequest) {
  try {
    const client = await inboxSession(request);
    const input = await jsonBody(request, 2048);
    const ids = inboxIds(input.ids);
    if (!ids) return send({ error: 'Choose 1–30 inbox entries.' }, 400);
    const { error } = await client.rpc('cadmium_read_notifications', { p_ids: ids });
    requireResult(error);
    return send({ ok: true });
  } catch (error) { return apiFailure(error); }
}
