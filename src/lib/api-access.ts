import 'server-only';
import{NextRequest,NextResponse}from'next/server';
import{serverSupabase}from'./server';
export const noStore={'Cache-Control':'private, no-store'};
export function uuid(value:unknown):value is string{return typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);}
export async function session(request?:NextRequest){
 const client=await serverSupabase();if(!client)throw Error('Service unavailable.');
 const user=(await client.auth.getUser()).data.user;if(!user)throw Error('Sign in required.');
 if(request&&request.method!=='GET'){const origin=request.headers.get('origin');if(origin&&origin!==new URL(process.env.NEXT_PUBLIC_SITE_URL||request.url).origin)throw Error('Invalid request origin.');}
 const profile=await client.from('profiles').select('deletion_requested_at').eq('id',user.id).single();if(profile.error||profile.data.deletion_requested_at)throw Error('Account is unavailable.');
 return{client,user};
}
export async function permittedModel(client:NonNullable<Awaited<ReturnType<typeof serverSupabase>>>,id:string){if(!uuid(id))throw Error('Model not found.');const{data,error}=await client.rpc('get_visible_model',{model_uuid:id});if(error||!data?.[0])throw Error('Model not found.');return data[0];}
export async function jsonBody(request:NextRequest,max=262144){const text=await request.text();if(text.length>max)throw Error('Request too large.');return JSON.parse(text);}
export function apiFailure(error:unknown){const msg=error instanceof Error?error.message:'Request failed.';const status=msg==='Sign in required.'?401:msg.includes('not found')?404:msg.includes('origin')?403:400;return NextResponse.json({error:msg},{status,headers:noStore});}
