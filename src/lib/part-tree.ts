import type{PartInfo}from'../components/three/model-scene';
export type PartNode={id:string;label:string;children:PartNode[];parts:string[];part?:PartInfo};
export function buildPartTree(parts:PartInfo[],label='Assembly'):PartNode{
 const root:PartNode={id:'root',label,children:[],parts:parts.map(p=>p.id)};
 for(const part of parts){let current=root;for(const group of part.groups){let next=current.children.find(n=>n.id===group.id);if(!next){next={...group,children:[],parts:[]};current.children.push(next);}next.parts.push(part.id);current=next;}current.children.push({id:part.id,label:part.name,children:[],parts:[part.id],part});}
 return root;
}
export function flattenTree(root:PartNode,closed:Set<string>,query=''):Array<{node:PartNode;depth:number}>{
 const q=query.toLowerCase().trim(),rows:Array<{node:PartNode;depth:number}>=[];
 const matches=(n:PartNode):boolean=>!q||n.label.toLowerCase().includes(q)||n.children.some(matches);
 const visit=(n:PartNode,depth:number,parentMatch=false)=>{const match=parentMatch||!q||n.label.toLowerCase().includes(q);if(!match&&!matches(n))return;rows.push({node:n,depth});if(!closed.has(n.id)||q)n.children.forEach(c=>visit(c,depth+1,match&&!!q));};
 visit(root,0);return rows;
}
