import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/server';
import { profileInput } from '@/lib/profile-input';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
export async function GET() {
  const client = await serverSupabase();
  const user = (await client?.auth.getUser())?.data.user;
  if (!user || !client) return NextResponse.json({ error: 'Sign in required.' }, { status: 401, headers });
  const { data, error } = await client.from('profiles').select('id,username,handle,bio,avatar_url').eq('id', user.id).single();
  if (error) return NextResponse.json({ error: 'Profile is temporarily unavailable.' }, { status: 503, headers });
  return NextResponse.json({ profile: data }, { headers });
}
export async function PATCH(request: NextRequest) {
  try {
    const client = await serverSupabase(); const user = (await client?.auth.getUser())?.data.user;
    if (!user || !client) return NextResponse.json({ error: 'Sign in required.' }, { status: 401, headers });
    const input = profileInput(await request.json());
    const { data, error } = await client.from('profiles').update(input).eq('id', user.id).select('id,username,handle,bio,avatar_url').single();
    if (error) return NextResponse.json({ error: error.code === '23505' ? 'That username is already taken.' : 'Could not save your profile.' }, { status: error.code === '23505' ? 409 : 400, headers });
    return NextResponse.json({ profile: data }, { headers });
  } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid profile.' }, { status: 400, headers }); }
}
