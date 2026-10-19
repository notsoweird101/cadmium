import {NextResponse} from 'next/server';
import {serverSupabase} from '@/lib/server';
export const dynamic='force-dynamic';
export async function GET(_r:Request,{params}:{params:Promise<{id:string}>}){
 const {id}=await params;const headers={'Cache-Control':'private, no-store'};
 if(!/^[a-f0-9-]{36}$/i.test(id))return NextResponse.json({error:'Profile not found.'},{status:404,headers});
 const client=await serverSupabase();if(!client)return NextResponse.json({error:'Activity is unavailable.'},{status:503,headers});
 const {data,error}=await client.rpc('get_upload_activity',{profile_id:id});
 if(error)return NextResponse.json({error:'Upload activity is temporarily unavailable.'},{status:503,headers});
 return NextResponse.json({days:data},{headers});
}
