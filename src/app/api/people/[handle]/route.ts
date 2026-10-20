import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/server';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
type Context = { params: Promise<{ handle: string }> };
export async function GET(request: NextRequest, { params }: Context) {
  const client = await serverSupabase(); if (!client) return NextResponse.json({ error: 'Community unavailable.' }, { status: 503, headers });
  const { handle } = await params;
  if (!/^[a-z][a-z0-9_]{2,29}$/.test(handle)) return NextResponse.json({ error: 'User not found.' }, { status: 404, headers });
  const { data: profile } = await client.from('profiles').select('id,handle,username,bio,avatar_url').eq('handle', handle).is('deletion_requested_at',null).maybeSingle();
  if (!profile) return NextResponse.json({ error: 'User not found.' }, { status: 404, headers });
  const user = (await client.auth.getUser()).data.user;
  if(user&&(await client.rpc('users_blocked',{a:user.id,b:profile.id})).data)return NextResponse.json({error:'User not found.'},{status:404,headers});
  const offset = Math.max(0,Math.min(10000,Number(request.nextUrl.searchParams.get('offset'))||0));
  const [followers, following, relationship, models] = await Promise.all([
    client.from('follows').select('*',{count:'exact',head:true}).eq('followed_id',profile.id),
    client.from('follows').select('*',{count:'exact',head:true}).eq('follower_id',profile.id),
    user ? client.from('follows').select('followed_id').eq('follower_id',user.id).eq('followed_id',profile.id).maybeSingle() : Promise.resolve({ data: null }),
    // Even the owner sees public uploads only on their public profile.
    client.from('models').select('id,title,description,tags,part_count,thumbnail_path,visibility').eq('owner_id',profile.id).eq('visibility','public').order('created_at',{ascending:false}).range(offset,offset+23),
  ]);
  if (followers.error || following.error || models.error) return NextResponse.json({ error: 'Profile is temporarily unavailable.' }, { status: 503, headers });
  const visible = await Promise.all((models.data ?? []).map(async m => {
    const signed = m.thumbnail_path ? await client.storage.from('models').createSignedUrl(m.thumbnail_path,300) : null;
    return { ...m, parts:m.part_count, category:'Community', thumbnail_url:signed?.data?.signedUrl };
  }));
  return NextResponse.json({ profile, followers:followers.count, following:following.count, isFollowing:Boolean(relationship.data), isOwner:user?.id===profile.id, models:visible }, { headers });
}
async function follow(request: NextRequest, context: Context, remove: boolean) {
  const client = await serverSupabase(); const user = (await client?.auth.getUser())?.data.user;
  if (!client || !user) return NextResponse.json({ error: 'Sign in required.' }, { status:401, headers });
  const { handle } = await context.params;
  const { data: target } = await client.from('profiles').select('id').eq('handle',handle).maybeSingle();
  if (!target) return NextResponse.json({ error:'User not found.' },{status:404,headers});
  if (target.id === user.id) return NextResponse.json({error:'You cannot follow yourself.'},{status:400,headers});
  const result = remove ? await client.from('follows').delete().eq('follower_id',user.id).eq('followed_id',target.id) : await client.from('follows').insert({follower_id:user.id,followed_id:target.id});
  if (result.error && result.error.code !== '23505') return NextResponse.json({error:'Could not update follow.'},{status:400,headers});
  return NextResponse.json({following:!remove},{headers});
}
export const POST = (r: NextRequest,c: Context) => follow(r,c,false);
export const DELETE = (r: NextRequest,c: Context) => follow(r,c,true);
