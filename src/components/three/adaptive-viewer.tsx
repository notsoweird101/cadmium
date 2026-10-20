'use client';
import{useEffect,useRef}from'react';import{useFrame,useThree}from'@react-three/fiber';
import * as THREE from 'three';
export function AdaptiveViewer({moving,recording,quality,partCount,onMetrics}:{moving:boolean;recording:boolean;quality:'auto'|'high';partCount:number;onMetrics?:(data:{fps:number;calls:number;triangles:number;geometries:number;dpr:number})=>void}){
 const{setDpr,setFrameloop,gl,invalidate,scene,camera,size}=useThree(),sample=useRef({time:0,frames:0}),callback=useRef(onMetrics),culled=useRef(new Set<THREE.Mesh>());callback.current=onMetrics;
 useEffect(()=>{culled.current.forEach(mesh=>{mesh.visible=!mesh.userData.userHidden;});culled.current.clear();
 if(moving&&!recording&&quality==='auto'&&partCount>300&&camera instanceof THREE.PerspectiveCamera){const scale=new THREE.Vector3(),center=new THREE.Vector3();scene.updateMatrixWorld(true);scene.traverse(object=>{if(!(object instanceof THREE.Mesh)||!object.userData.partId||!object.visible||object.userData.selected)return;const material=object.material as THREE.MeshStandardMaterial;if(material.transparent||material.clippingPlanes?.length)return;if(!object.geometry.boundingSphere)object.geometry.computeBoundingSphere();const sphere=object.geometry.boundingSphere!;center.copy(sphere.center).applyMatrix4(object.matrixWorld);object.getWorldScale(scale);const pixels=sphere.radius*Math.max(scale.x,scale.y,scale.z)/Math.max(.1,camera.position.distanceTo(center))*size.height/Math.tan(camera.fov*Math.PI/360);if(pixels<1.5){object.visible=false;culled.current.add(object);}});}
 invalidate();return()=>{culled.current.forEach(mesh=>{mesh.visible=!mesh.userData.userHidden;});culled.current.clear();};},[moving,recording,quality,partCount,scene,camera,size.height,invalidate]);
 useEffect(()=>{const visible=()=>{setFrameloop(document.hidden?'never':'demand');if(!document.hidden)invalidate();};document.addEventListener('visibilitychange',visible);visible();return()=>document.removeEventListener('visibilitychange',visible);},[setFrameloop,invalidate]);
 useEffect(()=>{const max=Math.min(devicePixelRatio,partCount>300?1.5:2);setDpr(quality==='auto'&&moving&&!recording?Math.min(max,.8):max);invalidate();},[moving,recording,quality,partCount,setDpr,invalidate]);
 useFrame((_,dt)=>{sample.current.time+=dt;sample.current.frames++;});
 useEffect(()=>{const previous=scene.onAfterRender;scene.onAfterRender=(...args)=>{previous?.apply(scene,args);if(sample.current.time>=1){callback.current?.({fps:Math.round(sample.current.frames/sample.current.time),calls:gl.info.render.calls,triangles:gl.info.render.triangles,geometries:gl.info.memory.geometries,dpr:gl.getPixelRatio()});sample.current={time:0,frames:0};}};return()=>{scene.onAfterRender=previous;};},[scene,gl]);
 return null;
}
