import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as access } from '../../src/app/api/access/route';
import { GET as read, POST as write } from '../../src/app/api/admin/route';
import { ADMIN_VIEWER_HEADER } from '../../src/lib/admin';

const { serverSupabase, rpc, getUser, profile, storageAdmin } = vi.hoisted(() => ({
  serverSupabase: vi.fn(), rpc: vi.fn(), getUser: vi.fn(), profile: vi.fn(),
  storageAdmin: vi.fn(() => { throw new Error('Admin flows must not use the service role'); }),
}));
vi.mock('server-only', () => ({}));
vi.mock('../../src/lib/server', () => ({ serverSupabase, storageAdmin }));

const origin = 'https://cadmium.test';
const viewerId = '0c8ee6c0-930c-4564-9efc-b0abcb813b08';
const userId = '57aae2da-41ac-4839-b7bd-4f8991445c41';
const roomId = 'b106489e-e69e-494f-922e-1178b009273c';
const member = { id: userId, username: 'A maker', handle: null, role: 'member' };
const room = { id: roomId, name: 'Design review', kind: 'team' };
const general = { id: '5c92404c-d729-4588-a8f8-c16261b21361', name: 'General', kind: 'general' };
const privateProviderText = 'internal provider detail, never a response field';

function get(path = '/api/admin', headers?: HeadersInit) { return new NextRequest(origin + path, { headers }); }
function post(input: unknown, overrides: Record<string, string | null> = {}) {
  const headers = new Headers({ origin, 'content-type': 'application/json' });
  for (const [key, value] of Object.entries(overrides)) value === null ? headers.delete(key) : headers.set(key, value);
  return new NextRequest(`${origin}/api/admin`, { method: 'POST', headers, body: typeof input === 'string' ? input : JSON.stringify(input) });
}
function result(data: unknown) { rpc.mockResolvedValue({ data, error: null }); }
function providerFailure(code: string, message = privateProviderText) {
  rpc.mockResolvedValue({ data: null, error: { code, message, hint: privateProviderText, details: privateProviderText } });
}
async function json(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const body = await response.text();
  expect(body).not.toContain(privateProviderText);
  return JSON.parse(body);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', origin);
  profile.mockResolvedValue({ data: { deletion_requested_at: null }, error: null });
  getUser.mockResolvedValue({ data: { user: { id: viewerId } } });
  serverSupabase.mockResolvedValue({ auth: { getUser }, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: profile }) }) }), rpc });
});
afterEach(() => {
  expect(storageAdmin).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

describe('GET /api/access', () => {
  it.each([['member', false], ['team_leader', false], ['admin', false], ['admin', true]])('projects %s access with readiness %s', async (role, adminReady) => {
    result({ role, adminReady, token: privateProviderText });
    expect(await json(await access(get('/api/access')), 200)).toEqual({ role, adminReady });
    expect(getUser).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledExactlyOnceWith('cadmium_access');
  });

  it('does not call the access RPC for an anonymous or mismatched session', async () => {
    await json(await access(get('/api/access', { [ADMIN_VIEWER_HEADER]: userId })), 401);
    getUser.mockResolvedValue({ data: { user: null } });
    await json(await access(get('/api/access')), 401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('fails closed on an invalid access response or unavailable RPC', async () => {
    result({ role: 'team_leader', adminReady: true });
    await json(await access(get('/api/access')), 503);
    providerFailure('PGRST202');
    await json(await access(get('/api/access')), 503);
  });
});

describe('GET /api/admin', () => {
  it('uses SQL paging and returns only the public admin fields', async () => {
    const page = Array.from({ length: 24 }, (_, index) => ({ ...member, id: `57aae2da-41ac-4839-b7bd-${String(index).padStart(12, '0')}` }));
    result(page.map(row => ({ ...row, email: privateProviderText })));
    expect(await json(await read(get('/api/admin?q=%20%40maker%20&offset=24')), 200)).toEqual({ members: page, offset: 24, nextOffset: 48 });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('cadmium_admin_members', { p_query: 'maker', p_offset: 24 });
    expect((await json(await read(get('/api/admin?offset=10000')), 200)).nextOffset).toBeNull();
  });

  it.each(['q=a&q=b', `q=${'a'.repeat(81)}`, 'q=%00', 'offset=-1', 'offset=1e2', 'offset=0%0a', 'offset=10001', 'view=rooms&q=a', 'view=unknown', 'actor=me'])(
    'rejects invalid query %s before the RPC', async query => {
      await json(await read(get(`/api/admin?${query}`)), 400);
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it('uses General moderation as a same-snapshot AAL2-admin check, then lists only team rooms', async () => {
    result([{ ...general, canModerate: true }, { ...room, canModerate: true, internal: privateProviderText }]);
    expect(await json(await read(get('/api/admin?view=rooms')), 200)).toEqual({ rooms: [room] });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('cadmium_rooms');
    result([{ ...general, canModerate: false }, { ...room, canModerate: true }]); // team leader can moderate their own team
    expect((await json(await read(get('/api/admin?view=rooms')), 403)).rooms).toBeUndefined();
  });

  it('does not expose members after a live admin/AAL2 denial', async () => {
    providerFailure('PT403');
    expect((await json(await read(get()), 403)).members).toBeUndefined();
  });
});

describe('POST /api/admin', () => {
  it.each([null, 'null', 'https://unrelated.test', 'http://cadmium.test', 'https://cadmium.test:444'])('rejects unverified Origin %s', async value => {
    await json(await write(post({ action: 'create-room', name: 'Test' }, { origin: value })), 403);
    expect(serverSupabase).not.toHaveBeenCalled();
  });

  it('requires JSON, bounds actual UTF-8 bytes and rejects malformed JSON', async () => {
    await json(await write(post('{}', { 'content-type': 'text/plain' })), 415);
    await json(await write(post('{}', { 'content-length': '2049' })), 413);
    await json(await write(post({ action: 'create-room', name: '👍'.repeat(520) }, { 'content-length': '42' })), 413);
    await json(await write(post('{')), 400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'set-role', userId, role: 'owner' },
    { action: 'set-role', userId: `${userId}\n`, role: 'admin' },
    { action: 'set-role', userId, role: 'member', aal2: true },
    { action: 'create-room', name: '  ' },
    { action: 'create-room', name: 'a'.repeat(81) },
    { action: 'create-room', name: 'line\nbreak' },
    { action: 'create-room', name: '\ud800' },
    { action: 'set-membership', userId, roomId, enabled: 'false' },
    { action: 'set-membership', userId, roomId },
    [],
  ].map(input => [input]))('rejects invalid command %j', async input => {
    await json(await write(post(input)), 400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('cannot set your own role or write on behalf of a switched account', async () => {
    expect(await json(await write(post({ action: 'set-role', userId: viewerId.toUpperCase(), role: 'member' })), 409)).toEqual({ error: 'You cannot change your own role.' });
    await json(await write(post({ action: 'create-room', name: 'Test' }, { [ADMIN_VIEWER_HEADER]: userId })), 401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('delegates all three commands to the user-scoped client with the exact SQL arguments', async () => {
    result({ ok: true, internal: privateProviderText });
    await json(await write(post({ action: 'set-role', userId: userId.toUpperCase(), role: 'team_leader' })), 200);
    await json(await write(post({ action: 'set-membership', userId, roomId, enabled: true })), 200);
    await json(await write(post({ action: 'set-membership', userId, roomId, enabled: false })), 200);
    result({ ...room, internal: privateProviderText });
    expect(await json(await write(post({ action: 'create-room', name: '  Design review  ' })), 201)).toEqual({ room });
    expect(rpc.mock.calls).toEqual([
      ['cadmium_set_role', { p_user: userId, p_role: 'team_leader' }],
      ['cadmium_admin_membership', { p_room: roomId, p_user: userId, p_enabled: true }],
      ['cadmium_admin_membership', { p_room: roomId, p_user: userId, p_enabled: false }],
      ['cadmium_admin_room', { p_name: 'Design review' }],
    ]);
  });

  it('fails on live SQL denial and exposes only selected safe conflict messages', async () => {
    const command = { action: 'create-room', name: 'Design review' };
    providerFailure('PT403');
    await json(await write(post(command)), 403);
    providerFailure('PT409');
    expect(await json(await write(post(command)), 409)).toEqual({ error: 'The change could not be completed. Check the selection and try again.' });
    providerFailure('PT409', 'That room name is unavailable.');
    expect(await json(await write(post(command)), 409)).toEqual({ error: 'That room name is already in use. Choose another name.' });
    providerFailure('PT404');
    await json(await write(post({ action: 'set-membership', userId, roomId, enabled: false })), 404);
    rpc.mockRejectedValue(new Error(privateProviderText));
    await json(await write(post(command)), 503);
  });
});
