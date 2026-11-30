import { NextRequest } from 'next/server';
import { serverSupabase } from '@/lib/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const maxBodyBytes = 2 * 1024 * 1024 + 64 * 1024; // Photo + multipart envelope, never CAD files.
const responseHeaders = ['content-type', 'content-disposition', 'allow'];
const noStore = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
type Context = { params: Promise<{ path: string[] }> };

function failure(error: string, status: number) {
  return Response.json({ error }, { status, headers: noStore });
}

function upstream(): URL | null {
  const onVercel = process.env.VERCEL === '1';
  try {
    const url = new URL(process.env.CADMIUM_API_URL || (onVercel ? '' : 'http://127.0.0.1:8015'));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (onVercel && (url.protocol !== 'https:' || !process.env.CADMIUM_GATEWAY_SECRET)) return null;
    return url;
  } catch { return null; }
}

async function boundedBody(request: NextRequest) {
  if (Number(request.headers.get('content-length')) > maxBodyBytes) return null;
  if (!request.body) return undefined;
  const chunks: Uint8Array[] = [];
  const reader = request.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return data;
}

/** Same-origin cookie adapter only. Authorization and application logic live in FastAPI. */
async function relay(request: NextRequest, { params }: Context) {
  const { path } = await params;
  if (path.length > 5 || path.some(segment => !/^[a-zA-Z0-9_-]{1,128}$/.test(segment))) return failure('Not found.', 404);
  const origin = upstream();
  if (!origin) return failure('The CADmium API is not connected.', 503);
  const operator = path.length === 1 && (path[0] === 'maintenance' || path[0] === 'operations');
  const write = request.method !== 'GET' && request.method !== 'HEAD';
  try {
    // OAuth/PKCE cookies stay on Next. Only the access token goes upstream;
    // FastAPI verifies it with Supabase before any identity-based access.
    if (write) {
      const browserOrigin = request.headers.get('origin');
      const browserSite = request.headers.get('sec-fetch-site');
      const siteOrigin = new URL(process.env.NEXT_PUBLIC_SITE_URL || request.url).origin;
      if ((browserOrigin && browserOrigin !== siteOrigin) || browserSite === 'cross-site' || (!browserOrigin && browserSite === 'same-site')) {
        return failure('Invalid request origin.', 403);
      }
    }
    const data = write ? await boundedBody(request) : undefined;
    if (data === null) return failure('Request too large.', 413);
    const headers = new Headers();
    const contentType = request.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    if (process.env.CADMIUM_GATEWAY_SECRET) headers.set('X-Cadmium-Gateway', process.env.CADMIUM_GATEWAY_SECRET);
    if (operator) {
      const authorization = request.headers.get('authorization');
      if (authorization) headers.set('Authorization', authorization);
    } else if (path[0] !== 'featured' && path[0] !== 'conversions') {
      const client = await serverSupabase();
      const token = (await client?.auth.getSession())?.data.session?.access_token;
      if (token) headers.set('Authorization', `Bearer ${token}`);
    }
    const address = new URL(`/api/${path.join('/')}`, origin);
    address.search = request.nextUrl.search;
    const response = await fetch(address, {
      method: request.method, headers, body: data, cache: 'no-store', redirect: 'manual',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(295_000)]),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return failure('The CADmium API returned an unexpected redirect.', 502);
    }
    const result = new Headers(noStore);
    for (const key of responseHeaders) {
      const value = response.headers.get(key);
      if (value) result.set(key, value);
    }
    // Preserve streaming GLB and ZIP responses, without forwarding cookies or
    // internal upstream headers. Browser uploads already go directly to Storage.
    return new Response(response.body, { status: response.status, headers: result });
  } catch {
    return failure('The CADmium API is temporarily unavailable. Please try again.', 503);
  }
}

export const GET = relay;
export const POST = relay;
export const PATCH = relay;
export const DELETE = relay;