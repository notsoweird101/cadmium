import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/server';
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  const client = await serverSupabase();
  if (!client) return NextResponse.json({ error: 'Community accounts are not connected.' }, { status: 503 });
  const q = (request.nextUrl.searchParams.get('q') ?? '').trim().replace(/^@/, '').slice(0,60);
  const offset = Math.max(0, Math.min(10000, Number(request.nextUrl.searchParams.get('offset')) || 0));
  const { data, error } = await client.rpc('search_profiles', { search_text: q, page_offset: Math.floor(offset) });
  if (error) return NextResponse.json({ error: 'People search is temporarily unavailable.' }, { status: 503 });
  return NextResponse.json({ profiles: data }, { headers: { 'Cache-Control': 'no-store' } });
}
