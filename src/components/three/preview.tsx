'use client';
import { useMemo, useRef } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { buildSample } from '@/lib/geometry';
import type { SampleKind } from '@/lib/catalog';
import { Studio } from './studio';
function ObjectPreview({ kind, active }: { kind: SampleKind; active: boolean }) {
  const object = useMemo(() => buildSample(kind), [kind]); const group = useRef<THREE.Group>(null);
  const size = useMemo(() => new THREE.Box3().setFromObject(object).getSize(new THREE.Vector3()), [object]);
  useFrame((_, dt) => { if (active && group.current) group.current.rotation.y += dt * .28; });
  return <group ref={group} scale={5.5 / Math.max(...size.toArray())} rotation={[-.45, .35, .1]}><primitive object={object} /></group>;
}
export default function Preview({ kind, active = false }: { kind: SampleKind; active?: boolean }) {
  return <Canvas dpr={1} frameloop={active ? 'always' : 'demand'} camera={{ position: [0, 3, 11], fov: 35 }} gl={{ alpha: true, antialias: true, preserveDrawingBuffer: true }}><Studio /><ObjectPreview kind={kind} active={active} /></Canvas>;
}