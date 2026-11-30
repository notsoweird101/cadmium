'use client';
import {useState,useRef,useEffect} from 'react';
import {useFrame} from '@react-three/fiber';
import * as THREE from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {DRACOLoader} from 'three/examples/jsm/loaders/DRACOLoader.js';
import {MeshoptDecoder} from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {prepareWireless} from '@/lib/wireless-finale';
import {disposeModel} from './use-model';
import type {StoryState} from '../landing';
export function WirelessFinale({state,onReady}:{state:React.RefObject<StoryState>;onReady:()=>void}){
 const [model,setModel]=useState<THREE.Group|null>(null),rig=useRef<THREE.Group>(null);
 useEffect(()=>{
  const controller=new AbortController();
  const draco=new DRACOLoader().setDecoderPath('/draco/');
  const loader=new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
  let source:THREE.Group|null=null,prepared:THREE.Group|null=null;
  async function load(){
   const response=await fetch('/api/featured/wireless',{signal:controller.signal});
   // An offline API or a newly private model is normal: keep the local gears.
   if(!response.ok){await response.body?.cancel();return;}
   const bytes=await response.arrayBuffer();
   if(controller.signal.aborted)return;
   const {scene}=await loader.parseAsync(bytes,'');
   if(controller.signal.aborted){disposeModel(scene);return;}
   source=scene;prepared=prepareWireless(scene);setModel(prepared);
  }
  load().catch(()=>{}).finally(()=>draco.dispose());
  return()=>{
   controller.abort();
   // Prepared meshes clone geometry/materials but may share source textures.
   prepared?.traverse(o=>{if(o instanceof THREE.Mesh){o.geometry.dispose();(o.material as THREE.Material).dispose();}});
   disposeModel(source);
  };
 },[]);
 useEffect(()=>{if(model)onReady();},[model,onReady]);
 useFrame(()=>{
  if(!rig.current||!model)return;const p=state.current.progress,mobile=state.current.mobile;
  const enter=THREE.MathUtils.smoothstep(p,.765,.89),spread=THREE.MathUtils.smoothstep(p,.78,.92);
  rig.current.visible=p>.755;
  rig.current.position.set(THREE.MathUtils.lerp(mobile?12:15,mobile?1.5:3.6,enter),mobile?-3.3:-.6,-1.5);
  rig.current.scale.setScalar(mobile?.032:.035);
  rig.current.rotation.set(-1.0,-.20,-.36+.15*spread);
  for(const child of model.children)child.position.copy(child.userData.offset).multiplyScalar(spread*1.35);
 });
 return model?<group ref={rig} visible={false}><primitive object={model} dispose={null}/></group>:null;
}
