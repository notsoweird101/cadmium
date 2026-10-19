export const maxAvatarBytes=2*1024*1024;
export function avatarFormat(bytes:Uint8Array){
  if(!bytes.length||bytes.length>maxAvatarBytes)throw new Error('Choose a JPG, PNG or WebP image of at most 2 MB.');
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'jpg';
  if([137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v))return 'png';
  const text=new TextDecoder('ascii');
  if(text.decode(bytes.slice(0,4))==='RIFF'&&text.decode(bytes.slice(8,12))==='WEBP')return 'webp';
  throw new Error('Unsupported photo. Upload a real JPG, PNG or WebP image; SVG and animated GIF are not accepted.');
}
