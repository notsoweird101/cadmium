import {NextRequest,NextResponse} from 'next/server';
import {serverSupabase,storageAdmin} from '@/lib/server';
import {cloudinaryConfig,uploadAvatar,deleteAvatar} from '@/lib/cloudinary';
import {avatarFormat,maxAvatarBytes} from '@/lib/avatar-validation';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const maxDuration=60;
const headers={'Cache-Control':'private, no-store'};
export function GET(){return NextResponse.json({available:Boolean(cloudinaryConfig()),maxBytes:maxAvatarBytes},{headers});}
export async function POST(request:NextRequest){
  try{
    const client=await serverSupabase(),user=(await client?.auth.getUser())?.data.user;
    if(!client||!user)return NextResponse.json({error:'Sign in required.'},{status:401,headers});
    if(!cloudinaryConfig())return NextResponse.json({error:'Profile photo uploads require the site owner to configure Cloudinary.'},{status:503,headers});
    const origin=request.headers.get('origin');if(origin&&origin!==new URL(process.env.NEXT_PUBLIC_SITE_URL||request.url).origin)return NextResponse.json({error:'Invalid request origin.'},{status:403,headers});
    if(Number(request.headers.get('content-length')||0)>maxAvatarBytes+65536)throw Error('Photo exceeds 2 MB.');
    const form=await request.formData(),file=form.get('photo');if(!(file instanceof File)||file.size>maxAvatarBytes)throw Error('Choose a photo of at most 2 MB.');
    const bytes=new Uint8Array(await file.arrayBuffer());avatarFormat(bytes);
    const quota=await client.rpc('reserve_avatar_upload');if(quota.error)return NextResponse.json({error:quota.error.message},{status:429,headers});
    const admin=storageAdmin(),old=await admin.from('profiles').select('avatar_public_id').eq('id',user.id).single();if(old.error)throw Error('Profile unavailable.');
    const uploaded=await uploadAvatar(bytes,user.id);
    const saved=await admin.from('profiles').update({avatar_url:uploaded.url,avatar_public_id:uploaded.publicId}).eq('id',user.id);
    if(saved.error){await deleteAvatar(uploaded.publicId,user.id).catch(()=>{});throw Error('Could not save profile photo.');}
    let cleanupPending=false;if(old.data.avatar_public_id)try{await deleteAvatar(old.data.avatar_public_id,user.id);}catch{cleanupPending=true;await admin.from('maintenance_jobs').insert({kind:'avatar',user_id:user.id,paths:[old.data.avatar_public_id]});}
    return NextResponse.json({avatar_url:uploaded.url,cleanupPending},{headers});
  }catch(e){return NextResponse.json({error:e instanceof Error?e.message:'Photo upload failed.'},{status:400,headers});}
}
