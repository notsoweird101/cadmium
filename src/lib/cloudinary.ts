import 'server-only';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
export function cloudinaryConfig(){
  let cloud=process.env.CLOUDINARY_CLOUD_NAME,key=process.env.CLOUDINARY_API_KEY,secret=process.env.CLOUDINARY_API_SECRET;
  if(process.env.CLOUDINARY_URL){try{const u=new URL(process.env.CLOUDINARY_URL);if(u.protocol==='cloudinary:'){cloud=u.hostname;key=decodeURIComponent(u.username);secret=decodeURIComponent(u.password);}}catch{}}
  if(!cloud||!key||!secret||!/^[a-z0-9_-]+$/i.test(cloud))return null;
  return{cloud,key,secret};
}
export function cloudinarySignature(values:Record<string,string>,secret:string){return createHash('sha1').update(Object.keys(values).sort().map(k=>`${k}=${values[k]}`).join('&')+secret).digest('hex');}
export async function uploadAvatar(bytes:Uint8Array,userId:string){
  const config=cloudinaryConfig();if(!config)throw Error('Cloudinary is not configured.');
  const publicId=`cadmium/avatars/${userId}/${randomUUID()}`;
  const params={timestamp:String(Math.floor(Date.now()/1000)),public_id:publicId,overwrite:'false',transformation:'c_fill,g_auto,h_256,w_256',format:'webp'};
  const form=new FormData();for(const[k,v]of Object.entries(params))form.set(k,v);
  form.set('api_key',config.key);form.set('signature',cloudinarySignature(params,config.secret));form.set('file',new Blob([bytes as Uint8Array<ArrayBuffer>]),'avatar');
  const r=await fetch(`https://api.cloudinary.com/v1_1/${config.cloud}/image/upload`,{method:'POST',body:form,signal:AbortSignal.timeout(25000)});
  if(!r.ok)throw Error('Cloudinary could not process this image. Check the photo and Cloudinary account settings.');
  const result=await r.json();
  const expected=cloudinarySignature({public_id:result.public_id,version:String(result.version)},config.secret),actual=String(result.signature??'');
  if(actual.length!==expected.length||!timingSafeEqual(Buffer.from(actual),Buffer.from(expected))||result.public_id!==publicId||result.resource_type!=='image'||result.format!=='webp')throw Error('Cloudinary returned an invalid image response.');
  const secure=new URL(result.secure_url);if(secure.protocol!=='https:'||secure.hostname!=='res.cloudinary.com'||!secure.pathname.startsWith(`/${config.cloud}/`))throw Error('Unexpected image delivery host.');
  return{url:secure.toString(),publicId};
}
export async function deleteAvatar(publicId:string,userId:string){
  if(!publicId.startsWith(`cadmium/avatars/${userId}/`))return;
  const config=cloudinaryConfig();if(!config)throw Error('Cloudinary unavailable');
  const params={timestamp:String(Math.floor(Date.now()/1000)),public_id:publicId,invalidate:'true'};
  const body=new URLSearchParams({...params,api_key:config.key,signature:cloudinarySignature(params,config.secret)});
  const r=await fetch(`https://api.cloudinary.com/v1_1/${config.cloud}/image/destroy`,{method:'POST',body,signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('Old profile photo cleanup needs a retry.');
}
