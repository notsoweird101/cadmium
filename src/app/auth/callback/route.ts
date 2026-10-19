import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/server';
import { safeAuthNext } from '@/lib/auth-redirect';
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get('code');
  const next = safeAuthNext(request.nextUrl.searchParams.get('next'));
  const client = await serverSupabase();
  if (client && !request.nextUrl.searchParams.has('error')) {
    // Google/PKCE links use code; Supabase custom email templates can use
    // token_hash + type. Never place access or refresh tokens in redirects.
    const hash = request.nextUrl.searchParams.get('token_hash');
    const type = request.nextUrl.searchParams.get('type');
    if (code) {
      const { error } = await client.auth.exchangeCodeForSession(code);
      if (!error) return NextResponse.redirect(new URL(next, request.url), { headers: { 'Cache-Control': 'no-store' } });
    } else if (hash && (type === 'email' || type === 'signup' || type === 'magiclink')) {
      const { error } = await client.auth.verifyOtp({ token_hash: hash, type });
      if (!error) return NextResponse.redirect(new URL(next, request.url), { headers: { 'Cache-Control': 'no-store' } });
    }
  }
  const failure = new URL('/sign-in', request.url); failure.searchParams.set('error', 'link'); failure.searchParams.set('next', next);
  return NextResponse.redirect(failure, { headers: { 'Cache-Control': 'no-store' } });
}