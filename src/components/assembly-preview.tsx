'use client';
import { Suspense } from 'react';
import { Canvas } from '@react-three/fiber';
import { OrbitControls, Bounds, useGLTF } from '@react-three/drei';
import { Studio } from './three/studio';
function PreviewModel({url}:{url:string}) { const {scene}=useGLTF(url);return <Bounds fit clip observe margin={1.2}><primitive object={scene}/></Bounds>; }
export default function AssemblyPreview({url}:{url:string}) {
  return <div className="assembly-preview" aria-label="Combined assembly preview"><Canvas camera={{position:[5,4,7],fov:40}} frameloop="demand"><Studio/><Suspense fallback={null}><PreviewModel key={url} url={url}/></Suspense><OrbitControls makeDefault enableDamping/></Canvas></div>;
}
