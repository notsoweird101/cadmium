// Versioned, bounded, JSON-only viewer state. Never contains signed URLs/tokens.
export type ViewState={v:1;camera:[number,number,number];target:[number,number,number];hidden:string[];selected:string|null;explode:number;section:boolean;axis:'x'|'y'|'z';cut:number;mode:'realistic'|'clay'|'wireframe'|'xray'|'edges';preset:'original'|'steel'|'aluminum'|'brass'|'plastic'|'carbon';grid:boolean};
export function validateView(input:unknown):ViewState{
 const b=input as Partial<ViewState>;if(!b||b.v!==1)throw Error('Unsupported saved view.');
 const vector=(a:unknown):[number,number,number]=>{if(!Array.isArray(a)||a.length!==3||a.some(n=>typeof n!=='number'||!Number.isFinite(n)||Math.abs(n)>10000))throw Error('Invalid camera position.');return a as [number,number,number];};
 const range=(n:unknown,min:number,max:number)=>{if(typeof n!=='number'||!Number.isFinite(n)||n<min||n>max)throw Error('Invalid view setting.');return n;};
 if(!Array.isArray(b.hidden)||b.hidden.length>20000||b.hidden.some(s=>typeof s!=='string'||s.length>512))throw Error('Invalid hidden parts.');
 if(b.selected!==null&&(typeof b.selected!=='string'||b.selected.length>512))throw Error('Invalid selected part.');
 if(!['x','y','z'].includes(b.axis!)||!['realistic','clay','wireframe','xray','edges'].includes(b.mode!)||!['original','steel','aluminum','brass','plastic','carbon'].includes(b.preset!))throw Error('Invalid presentation mode.');
 return{v:1,camera:vector(b.camera),target:vector(b.target),hidden:[...new Set(b.hidden)],selected:b.selected!,explode:range(b.explode,0,1),section:!!b.section,axis:b.axis!,cut:range(b.cut,0,100),mode:b.mode!,preset:b.preset!,grid:!!b.grid};
}
export const presentations={
 studio:{mode:'realistic',preset:'original',explode:0,section:false,grid:false},
 exploded:{mode:'realistic',preset:'original',explode:.65,section:false,grid:true},
 xray:{mode:'xray',preset:'original',explode:0,section:false,grid:false},
 section:{mode:'clay',preset:'original',explode:0,section:true,axis:'x',cut:50,grid:false},
} as const;
