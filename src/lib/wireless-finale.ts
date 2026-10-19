import * as THREE from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// Exact uploaded GLB, downloaded via the public CADmium model API. Geometry is
// not recreated or simplified: merge equivalent render materials within physical
// layers to avoid 755 React components/draw calls in the landing-page story.
export const wirelessModelId='14d126ff-2066-402c-acd1-bd3c71f4215e';
export const wirelessSourceParts=755;
export function wirelessLayer(name:string,z:number,size:THREE.Vector3){
  if(name==='CAD_part_747')return {name:'Cover',offset:new THREE.Vector3(0,0,48)};
  if(name.startsWith('Wireless_base'))return {name:'Base',offset:new THREE.Vector3(0,0,-27)};
  if(name.startsWith('Wireless_stand'))return {name:'Stand',offset:new THREE.Vector3(16,0,-40)};
  if(name.startsWith('Wireless_ring'))return {name:'Ring',offset:new THREE.Vector3(0,0,32)};
  if(name==='Coil'||z>6)return {name:'Charging layer',offset:new THREE.Vector3(0,0,20)};
  if(z<0&&size.z>8)return {name:'Power pack',offset:new THREE.Vector3(0,0,-12)};
  return {name:'Circuit assembly',offset:new THREE.Vector3(0,0,5)};
}
export function prepareWireless(source:THREE.Object3D){
  source.updateMatrixWorld(true);
  const root=new THREE.Group();root.name='wireless-finale';
  const bins=new Map<string,{geometry:THREE.BufferGeometry[];material:THREE.MeshStandardMaterial;offset:THREE.Vector3;layer:string}>();let count=0;
  source.traverse(object=>{
    if(!(object instanceof THREE.Mesh))return;count++;
    const box=new THREE.Box3().setFromObject(object),size=box.getSize(new THREE.Vector3()),z=box.getCenter(new THREE.Vector3()).z;
    const layer=wirelessLayer(object.name,z,size),original=(Array.isArray(object.material)?object.material[0]:object.material) as THREE.MeshStandardMaterial;
    // Imported source has solid colors, no external textures. Preserve mapped
    // materials separately if a later revision adds textures.
    const key=[layer.name,original.color?.getHexString(),original.metalness,original.roughness,original.map?.uuid||'',original.vertexColors].join('|');
    if(!bins.has(key)){const material=original.clone();material.transparent=false;material.opacity=1;bins.set(key,{geometry:[],material,offset:layer.offset,layer:layer.name});}
    const geometry=object.geometry.clone();
    // Meshopt uses normalized integer attributes. Dequantize through getters
    // before baking world transforms; writing millimeters back into Int16 would
    // clamp coordinates and collapse the assembly into a speck.
    for(const name of Object.keys(geometry.attributes)){
      const attr=geometry.getAttribute(name),values=new Float32Array(attr.count*attr.itemSize);
      for(let i=0;i<attr.count;i++)for(let j=0;j<attr.itemSize;j++)values[i*attr.itemSize+j]=attr.getComponent(i,j);
      geometry.setAttribute(name,new THREE.BufferAttribute(values,attr.itemSize));
    }
    geometry.applyMatrix4(object.matrixWorld);bins.get(key)!.geometry.push(geometry);
  });
  for(const value of bins.values()){
    const merged=mergeGeometries(value.geometry,false);
    if(merged){const mesh=new THREE.Mesh(merged,value.material);mesh.name=value.layer;mesh.userData.offset=value.offset;root.add(mesh);value.geometry.forEach(g=>g.dispose());}
    else for(const geometry of value.geometry){const mesh=new THREE.Mesh(geometry,value.material);mesh.name=value.layer;mesh.userData.offset=value.offset;root.add(mesh);}
  }
  root.userData.sourceParts=count;
  return root;
}
