import{NextRequest,NextResponse}from'next/server';
import{session,apiFailure,noStore}from'@/lib/api-access';
export const dynamic='force-dynamic';
export async function GET(r:NextRequest){try{const{client,user}=await session();const follows=await client.from('follows').select('followed_id').eq('follower_id',user.id).limit(1000);if(follows.error)throw Error('Following feed unavailable.');const ids=(follows.data??[]).map(f=>f.followed_id);const prefs=await client.from('profiles').select('notify_following,notifications_seen_at').eq('id',user.id).single();if(!ids.length)return NextResponse.json({models:[],events:[],enabled:prefs.data?.notify_following??false},{headers:noStore});
 const offset=Math.max(0,Math.min(10000,Number(r.nextUrl.searchParams.get('offset'))||0));const models=await client.from('models').select('*').eq('visibility','public').in('owner_id',ids).order('created_at',{ascending:false}).range(offset,offset+23);if(models.error)throw Error('Following feed unavailable.');
 const visible=await Promise.all(models.data.map(async m=>{const signed=m.thumbnail_path?await client.storage.from('models').createSignedUrl(m.thumbnail_path,120):null;return{...m,parts:m.part_count,category:'Following',thumbnail_url:signed?.data?.signedUrl};}));
 // In-app inbox derived from retained versions, never a private notification copy.
 // RLS + inner public-model filter recheck current visibility on every read.
 let events:any[]=[];if(prefs.data?.notify_following){const revisions=await client.from('model_versions').select('id,model_id,number,label,created_at,models!inner(title,visibility,owner_id)').eq('models.visibility','public').in('models.owner_id',ids).order('created_at',{ascending:false}).limit(30);events=(revisions.data??[]).map(v=>({...v,unread:Date.parse(v.created_at)>Date.parse(prefs.data.notifications_seen_at)}));}
 return NextResponse.json({models:visible,events,enabled:prefs.data?.notify_following??false},{headers:noStore});}catch(e){return apiFailure(e);}}
