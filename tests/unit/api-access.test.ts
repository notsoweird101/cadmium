import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError, apiFailure, jsonBody, session } from '../../src/lib/api-access';
import { proxy } from '../../src/proxy';

vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({ serverSupabase: vi.fn(), getUser: vi.fn(), getProfile: vi.fn() }));
vi.mock('../../src/lib/server', () => ({ serverSupabase: mocks.serverSupabase }));

const site = 'https://cadmium.example';
const cookie = 'sb-test-auth-token=session-fixture';
const client = {
  auth: { getUser: mocks.getUser },
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.getProfile }) }) }),
};

function request(method: string, path: string, headers: HeadersInit = {}) {
  // Next can construct this URL from the listener's bind address, not Host.
  return new NextRequest(`http://0.0.0.0:5193${path}`, { method, headers });
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', site);
  vi.resetAllMocks();
  mocks.serverSupabase.mockResolvedValue(client);
  mocks.getUser.mockResolvedValue({ data: { user: { id: 'active-user' } }, error: null });
  mocks.getProfile.mockResolvedValue({ data: { deletion_requested_at: null }, error: null });
});
afterEach(() => vi.unstubAllEnvs());

describe('proxy origin checks', () => {
  it.each([
    ['PATCH', '/api/profile'],
    ['POST', '/api/profile/avatar'],
    ['POST', '/api/people/maker'],
    ['DELETE', '/api/models/some-id'],
    ['DELETE', '/api/chat/some-room'],
    ['POST', '/api/uploads'],
    ['POST', '/api/operations'],
  ])('requires the configured Origin for cookie-authenticated %s %s', async (method, path) => {
    for (const origin of [undefined, 'null', 'https://another.cadmium.example', `${site}/`, `${site}, ${site}`]) {
      const headers = { cookie, ...(origin === undefined ? {} : { origin }) };
      const response = proxy(request(method, path, headers));
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({ error: 'Invalid request origin.' });
    }
    expect(proxy(request(method, path, { cookie, origin: site })).headers.get('x-middleware-next')).toBe('1');
  });

  it('lets a cookieless operations client reach bearer verification without treating bearer headers as a cookie bypass', () => {
    const authorization = 'Bearer operations-fixture';
    expect(proxy(request('POST', '/api/operations', { authorization })).headers.get('x-middleware-next')).toBe('1');
    expect(proxy(request('POST', '/api/operations', { authorization, origin: 'https://other.example' })).status).toBe(403);
    expect(proxy(request('POST', '/api/operations', { authorization, cookie })).status).toBe(403);
    expect(proxy(request('POST', '/api/profile', { authorization, cookie })).status).toBe(403);
    expect(proxy(request('POST', '/api/conversions/f3d')).headers.get('x-middleware-next')).toBe('1');
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('does not apply write checks to %s', method => {
    expect(proxy(request(method, '/api/workspace', { cookie })).headers.get('x-middleware-next')).toBe('1');
  });

  it('only falls back to literal loopback hosts when no canonical site is configured', () => {
    const origin = 'http://127.0.0.1:5193';
    const headers = { host: '127.0.0.1:5193', origin, cookie };
    expect(proxy(request('POST', '/api/workspace', headers)).status).toBe(403);
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', undefined);
    expect(proxy(request('POST', '/api/workspace', headers)).headers.get('x-middleware-next')).toBe('1');
    expect(proxy(request('POST', '/api/workspace', { ...headers, host: '127.0.0.1:5194' })).status).toBe(403);
    expect(proxy(request('POST', '/api/workspace', {
      'x-forwarded-host': '127.0.0.1:5193', host: 'foreign.example', origin: 'http://foreign.example', cookie,
    })).status).toBe(403);
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'not a URL');
    expect(proxy(request('POST', '/api/workspace', headers)).status).toBe(403);
  });
});

describe('document policy', () => {
  it('forwards a fresh policy and authorizes only the configured backend network origins', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://database.example/storage');
    const response = proxy(request('GET', '/', { 'content-security-policy': "script-src 'unsafe-inline'", 'x-nonce': 'not-trusted' }));
    const policy = response.headers.get('content-security-policy');
    expect(response.headers.get('x-middleware-request-content-security-policy')).toBe(policy);
    expect(policy).toContain("connect-src 'self' data: blob: https://database.example wss://database.example;");
    expect(policy).not.toContain('not-trusted');
    expect(policy).not.toContain('/storage');
    expect(policy).not.toBe(proxy(request('GET', '/')).headers.get('content-security-policy'));
  });
});

describe('shared verified session', () => {
  it('keeps the existing session() and session(request) return shape', async () => {
    const expected = { client, user: { id: 'active-user' } };
    await expect(session()).resolves.toEqual(expected);
    await expect(session(request('POST', '/api/chat/room', { cookie, origin: site }))).resolves.toEqual(expected);
  });

  it('checks Origin before contacting authentication', async () => {
    await expect(session(request('POST', '/api/chat/room', { cookie }))).rejects.toMatchObject({ status: 403 });
    expect(mocks.serverSupabase).not.toHaveBeenCalled();
  });

  it('distinguishes missing sessions, inactive profiles and provider outages', async () => {
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: { name: 'AuthSessionMissingError' } });
    await expect(session()).rejects.toMatchObject({ status: 401, message: 'Sign in required.' });
    mocks.getProfile.mockResolvedValueOnce({ data: { deletion_requested_at: '2026-12-07' }, error: null });
    await expect(session()).rejects.toMatchObject({ status: 403, message: 'Account is unavailable.' });
    mocks.getProfile.mockResolvedValueOnce({ data: null, error: null });
    await expect(session()).rejects.toMatchObject({ status: 403 });
    mocks.getProfile.mockResolvedValueOnce({ data: null, error: { message: 'internal DB failure' } });
    await expect(session()).rejects.toMatchObject({ status: 503, message: 'Service unavailable.' });
    mocks.getUser.mockRejectedValueOnce(new Error('private provider detail'));
    await expect(session()).rejects.toMatchObject({ status: 503, message: 'Service unavailable.' });
    mocks.serverSupabase.mockResolvedValueOnce(null);
    await expect(session()).rejects.toMatchObject({ status: 503 });
  });
});

function fromStream(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  const init = { method: 'POST', duplex: 'half', body, headers: { 'content-type': 'application/json', ...headers } };
  return new Request(site, init);
}
const utf8 = new TextEncoder();

describe('bounded JSON reader', () => {
  it('decodes split UTF-8 up to the exact byte limit and accepts JSON media-type parameters', async () => {
    const bytes = utf8.encode('{"name":"café"}');
    const split = bytes.indexOf(0xc3) + 1;
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    } });
    const req = fromStream(stream, { 'content-type': 'Application/JSON; charset=utf-8' });
    await expect(jsonBody(req, bytes.length)).resolves.toEqual({ name: 'café' });
  });

  it('rejects a length above the cap before acquiring the body reader', async () => {
    const stream = new ReadableStream<Uint8Array>();
    const getReader = vi.spyOn(stream, 'getReader');
    await expect(jsonBody(fromStream(stream, { 'content-length': '65536' }), 8)).rejects.toMatchObject({ status: 413 });
    expect(getReader).not.toHaveBeenCalled();
  });

  it.each([{}, { 'content-length': '4' }])('cancels input beyond the byte cap without trusting lengths (%j)', async headers => {
    const cancel = vi.fn();
    const bytes = utf8.encode('{"name":"café"}');
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.subarray(0, 5));
      controller.enqueue(bytes.subarray(5));
    }, cancel });
    await expect(jsonBody(fromStream(stream, headers as Record<string, string>), bytes.length - 1)).rejects.toMatchObject({ status: 413 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it.each(['', 'null', '[]', '42', 'internal-sensitive-parse-input'])('uses fixed JSON errors for %j', async body => {
    const req = new Request(site, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    await expect(jsonBody(req)).rejects.toMatchObject({ status: 400, message: 'Send a valid JSON object.' });
  });

  it('rejects invalid UTF-8 and a non-JSON Content-Type', async () => {
    const req = new Request(site, { method: 'POST', headers: { 'content-type': 'application/json' }, body: new Uint8Array([255]) });
    await expect(jsonBody(req)).rejects.toMatchObject({ status: 400 });
    await expect(jsonBody(new Request(site, { method: 'POST', body: '{}' }))).rejects.toMatchObject({ status: 415 });
  });
});

describe('safe API failure responses', () => {
  it('uses typed statuses and only returns approved legacy messages', async () => {
    expect(apiFailure(new ApiRequestError('tooLarge')).status).toBe(413);
    expect(apiFailure(new Error('Invalid camera position.')).status).toBe(400);
    for (const error of [new Error('token not found at internal.example'), { status: 403, message: 'internal detail' }]) {
      const response = apiFailure(error);
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({ error: 'Service unavailable.' });
    }
  });
});
