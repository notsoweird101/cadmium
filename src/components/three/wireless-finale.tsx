'use client';
import {useMemo,useRef,useEffect} from 'react';
import {useGLTF} from '@react-three/drei';
import {useFrame} from '@react-three/fiber';
import * as THREE from 'three';
import {prepareWireless} from '@/lib/wireless-finale';
import type {StoryState} from '../landing';
export function WirelessFinale({state,onReady}:{state:React.RefObject<StoryState>;onReady:()=>void}){
 const {scene}=useGLTF('/models/wireless-assembly.glb');
 const model=useMemo(()=>prepareWireless(scene),[scene]),rig=useRef<THREE.Group>(null);
 useEffect(()=>{onReady();return()=>{model.traverse(o=>{if(o instanceof THREE.Mesh){o.geometry.dispose();(o.material as THREE.Material).dispose();}});};},[model,onReady]);
 useFrame(()=>{
  if(!rig.current)return;const p=state.current.progress,mobile=state.current.mobile;
  const enter=THREE.MathUtils.smoothstep(p,.765,.89),spread=THREE.MathUtils.smoothstep(p,.78,.92);
  rig.current.visible=p>.755;
  rig.current.position.set(THREE.MathUtils.lerp(mobile?12:15,mobile?1.5:3.6,enter),mobile?-3.3:-.6,-1.5);
  rig.current.scale.setScalar(mobile?.032:.035);
  rig.current.rotation.set(-1.0,-.20,-.36+.15*spread);
  for(const child of model.children)child.position.copy(child.userData.offset).multiplyScalar(spread*1.35);
 });
 return <group ref={rig} visible={false}><primitive object={model} dispose={null}/></group>;
}
