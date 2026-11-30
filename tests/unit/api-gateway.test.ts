import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DELETE, GET, POST } from '../../src/app/api/[...path]/route';
import { serverSupabase } from '../../src/lib/server';

vi.mock('../../src/lib/server', () => ({ serverSupabase: vi.fn() }));
const session = vi.mocked(serverSupabase);
const site = 'https://cadmium.example';
const route = (...path: string[]) => ({ params: Promise.resolve({ path }) });

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', site);
  vi.stubEnv('CADMIUM_API_URL', 'https://backend.example');
  vi.stubEnv('CADMIUM_GATEWAY_SECRET', 'fixture-shared-key');
  vi.stubEnv('VERCEL', '1');
  session.mockReset();
  session.mockResolvedValue(null);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('relays session access tokens but not incoming cookie, authorization, or gateway headers', async () => {
  session.mockResolvedValue({ auth: { getSession: async () => ({ data: { session: { access_token: 'verified-upstream' } } }) } } as never);
  const send = vi.fn(async (_address: URL, _init: RequestInit) => Response.json({ models: [] }, { headers: {'Set-Cookie': 'internal=secret'} }));
  vi.stubGlobal('fetch', send);
  const response = await GET(new NextRequest(`${site}/api/models?scope=saved`, {
    headers: { Cookie: 'session=refresh-token', Authorization: 'Bearer forged', 'X-Cadmium-Gateway': 'forged' },
  }), route('models'));
  const [address, init] = send.mock.calls[0];
  expect(String(address)).toBe('https://backend.example/api/models?scope=saved');
  const headers = new Headers(init.headers);
  expect(headers.get('authorization')).toBe('Bearer verified-upstream');
  expect(headers.get('x-cadmium-gateway')).toBe('fixture-shared-key');
  expect(headers.has('cookie')).toBe(false);
  expect(init.redirect).toBe('manual');
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(await response.json()).toEqual({ models: [] });
});

it('rejects cross-origin mutations, traversal segments and excessive request sizes before calling upstream', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  const wrongOrigin = new NextRequest(`${site}/api/models/123`, { method: 'DELETE', headers: { Origin: 'https://other.example' } });
  expect((await DELETE(wrongOrigin, route('models', '123'))).status).toBe(403);
  expect((await GET(new NextRequest(`${site}/api/models/123`), route('models', '../healthz'))).status).toBe(404);
  const oversized = new NextRequest(`${site}/api/uploads`, { method: 'POST', body: new Uint8Array(2 * 1024 * 1024 + 65537) });
  expect((await POST(oversized, route('uploads'))).status).toBe(413);
  expect(session).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('forwards the scheduler token only on operator routes and preserves attachment streams', async () => {
  const send = vi.fn(async (_address: URL, _init: RequestInit) => new Response(new Uint8Array([80, 75, 3, 4]), {
    headers: {'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="export.zip"'},
  }));
  vi.stubGlobal('fetch', send);
  const cron = await GET(new NextRequest(`${site}/api/maintenance?dryRun=true`, {
    headers: {Authorization: 'Bearer fixture-cron'},
  }), route('maintenance'));
  expect(new Headers(send.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer fixture-cron');
  expect(session).not.toHaveBeenCalled();
  expect(cron.headers.get('content-disposition')).toContain('export.zip');
  expect(Array.from(new Uint8Array(await cron.arrayBuffer()))).toEqual([80, 75, 3, 4]);
  await GET(new NextRequest(`${site}/api/account`, {headers: {Authorization: 'Bearer fixture-cron'}}), route('account'));
  expect(new Headers(send.mock.calls[1][1].headers).has('Authorization')).toBe(false);
});

it('fails closed without a hosted gateway key, on redirects, or on upstream connection failure', async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response(null, {status: 307, headers: {Location: 'https://wrong.example'}}))
    .mockRejectedValueOnce(new Error('private upstream details'));
  vi.stubGlobal('fetch', send);
  const request = new NextRequest(`${site}/api/conversions/f3d`);
  vi.stubEnv('CADMIUM_GATEWAY_SECRET', '');
  expect((await GET(request, route('conversions', 'f3d'))).status).toBe(503);
  expect(send).not.toHaveBeenCalled();
  vi.stubEnv('CADMIUM_GATEWAY_SECRET', 'fixture-shared-key');
  expect((await GET(request, route('conversions', 'f3d'))).status).toBe(502);
  const failed = await GET(request, route('conversions', 'f3d'));
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain('private upstream details');
});
