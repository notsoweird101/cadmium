import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { serverSupabase } from './server';

export const noStore = { 'Cache-Control': 'private, no-store' };

const errors = {
  invalidOrigin: [403, 'Invalid request origin.'],
  signIn: [401, 'Sign in required.'],
  accountUnavailable: [403, 'Account is unavailable.'],
  modelNotFound: [404, 'Model not found.'],
  invalidJson: [400, 'Send a valid JSON object.'],
  invalidLength: [400, 'Invalid request length.'],
  tooLarge: [413, 'Request too large.'],
  unsupportedMediaType: [415, 'Send requests as application/json.'],
  unavailable: [503, 'Service unavailable.'],
} as const;

type ErrorCode = keyof typeof errors;
export class ApiRequestError extends Error {
  readonly status: (typeof errors)[ErrorCode][0];
  constructor(readonly code: ErrorCode) {
    super(errors[code][1]);
    this.name = 'ApiRequestError';
    this.status = errors[code][0];
  }
}

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

function writeOrigin(request: NextRequest): string | null {
  const configured = process.env.NEXT_PUBLIC_SITE_URL;
  try {
    if (configured) {
      const site = new URL(configured);
      if (site.username || site.password || !(site.protocol === 'https:' ||
        (site.protocol === 'http:' && loopbackHost.test(site.host)))) return null;
      return site.origin;
    }
    // Permit unconfigured loopback runs (including next start). Do not infer a
    // public origin from Host, X-Forwarded-Host, or Next's own bind address.
    const host = request.headers.get('host');
    const scheme = request.nextUrl.protocol;
    return host && loopbackHost.test(host) && (scheme === 'http:' || scheme === 'https:')
      ? new URL(`${scheme}//${host}`).origin : null;
  } catch { return null; }
}

export function assertWriteOrigin(request: NextRequest) {
  if (safeMethods.has(request.method)) return;
  const origin = request.headers.get('origin');
  // Without an ambient cookie, let the handler return its normal result (guest
  // rejection, retired endpoint, or the independent /api/operations bearer
  // check). Authorization headers never exempt requests carrying cookies.
  if (origin === null && !request.headers.has('cookie')) return;
  if (origin === null || origin !== writeOrigin(request)) throw new ApiRequestError('invalidOrigin');
}

export function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}

export async function session(request?: NextRequest) {
  if (request) assertWriteOrigin(request);
  try {
    const client = await serverSupabase();
    if (!client) throw new ApiRequestError('unavailable');
    const { data, error } = await client.auth.getUser();
    if (error && error.name !== 'AuthSessionMissingError' && ![400, 401, 403].includes(error.status ?? 0)) {
      throw new ApiRequestError('unavailable');
    }
    const user = data.user;
    if (error || !user) throw new ApiRequestError('signIn');
    const profile = await client.from('profiles').select('deletion_requested_at').eq('id', user.id).maybeSingle();
    if (profile.error) throw new ApiRequestError('unavailable');
    if (!profile.data || profile.data.deletion_requested_at) throw new ApiRequestError('accountUnavailable');
    return { client, user };
  } catch (error) {
    if (error instanceof ApiRequestError) throw error;
    throw new ApiRequestError('unavailable');
  }
}

export async function permittedModel(client: NonNullable<Awaited<ReturnType<typeof serverSupabase>>>, id: string) {
  if (!uuid(id)) throw new ApiRequestError('modelNotFound');
  const { data, error } = await client.rpc('get_visible_model', { model_uuid: id });
  if (error) throw new ApiRequestError('unavailable');
  if (!data?.[0]) throw new ApiRequestError('modelNotFound');
  return data[0];
}

export async function jsonBody(request: Request, maxBytes = 256 * 1024) {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new ApiRequestError('unsupportedMediaType');
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) throw new ApiRequestError('invalidLength');
    if (Number(declared) > maxBytes) throw new ApiRequestError('tooLarge');
  }
  if (!request.body || request.bodyUsed || request.body.locked) throw new ApiRequestError('invalidJson');

  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new ApiRequestError('tooLarge');
      text += decoder.decode(value, { stream: true });
    }
    const value = JSON.parse(text + decoder.decode());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiRequestError('invalidJson');
    // Check domain fields at the route; this helper only validates the envelope.
    return value;
  } catch (error) {
    // Do not wait for cancellation of a body that might also have been teed by
    // the framework. Never send decoder/JSON parser details to the caller.
    void reader.cancel().catch(() => {});
    if (error instanceof ApiRequestError) throw error;
    throw new ApiRequestError('invalidJson');
  } finally {
    reader.releaseLock();
  }
}

// Transitional allowlist for fixed, user-facing validation errors in legacy
// routes. Never pass arbitrary exception or provider messages through to JSON.
const legacyErrors = new Map<string, number>([
  ['View not found.', 404], ['Revision not found.', 404], ['Collection not found.', 404],
  ['Only the owner can set an opening view.', 403], ['Only the owner can change the thumbnail.', 403],
  ['Thumbnail exceeds 2 MB.', 413], ['Choose a PNG thumbnail below 2 MB.', 400], ['Invalid PNG thumbnail.', 400],
  ['Unsupported saved view.', 400], ['Invalid camera position.', 400], ['Invalid view setting.', 400],
  ['Invalid hidden parts.', 400], ['Invalid selected part.', 400], ['Invalid presentation mode.', 400],
  ['Opening view must use the latest revision.', 400], ['Saved view limit reached (500). Delete unused views first.', 400],
  ['Describe the issue in 10–2000 characters.', 400], ['Choose a model or user to report.', 400],
  ['Report limit reached. Try again later.', 400],
  ['Enter your account email and DELETE MY ACCOUNT to confirm.', 400],
  ['Name a collection (1–80 characters).', 400], ['Collection limit reached.', 400],
  ['Invalid collection item.', 400], ['Choose another user.', 400], ['Unknown workspace action.', 400],
]);

export function apiFailure(error: unknown) {
  if (error instanceof ApiRequestError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
  }
  if (error instanceof Error) {
    const status = legacyErrors.get(error.message);
    if (status) return NextResponse.json({ error: error.message }, { status, headers: noStore });
  }
  const [status, message] = errors.unavailable;
  return NextResponse.json({ error: message }, { status, headers: noStore });
}
