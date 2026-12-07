import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { apiFailure, assertWriteOrigin, noStore } from './lib/api-access';

function supabaseSources() {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (raw) {
    try {
      const url = new URL(raw);
      if (!url.username && !url.password && (url.protocol === 'https:' || url.protocol === 'http:')) {
        return { http: ` ${url.origin}`, realtime: ` ${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}` };
      }
    } catch { /* An unconfigured guest build needs only local assets. */ }
  }
  return { http: '', realtime: '' };
}

function pagePolicy(nonce: string) {
  const { http, realtime } = supabaseSources();
  const dev = process.env.NODE_ENV === 'development';
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'${dev ? " 'unsafe-eval'" : ''}`,
    "script-src-attr 'none'",
    // React and the Three/WebGL UI emit inline presentation styles, not scripts.
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: https://res.cloudinary.com https://*.googleusercontent.com${http}`,
    "font-src 'self'",
    `connect-src 'self' data: blob:${http}${realtime}${dev ? ' ws: wss:' : ''}`,
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
}

export function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (path === '/api' || path.startsWith('/api/')) {
    try { assertWriteOrigin(request); } catch (error) { return apiFailure(error); }
    return NextResponse.next();
  }

  // RootLayout must render per request. Next reads the *forwarded request*
  // policy and adds its nonce to the framework and inline hydration scripts.
  const nonce = randomBytes(16).toString('base64');
  const policy = pagePolicy(nonce);
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  response.headers.set('Cache-Control', noStore['Cache-Control']);
  return response;
}

export const config = {
  matcher: ['/((?!_next/|(?:draco|occt|fonts|images|models)/|cad-import\\.worker\\.js$|icon\\.svg$|favicon\\.ico$).*)'],
};
