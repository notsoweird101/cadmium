'use client';
import * as THREE from 'three';
import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { type PartInfo } from './model-scene';
// Stencil winding count over the actual displayed transforms. This also follows
// the story camera rig, exploded components, and the current gear phase.
export function SectionCap({ parts, plane, hidden }: { parts: PartInfo[]; plane: THREE.Plane; axis: 'x' | 'y' | 'z'; offset: number; hidden: Set<string>; explode: number; scale: number }) {
  const { scene } = useThree();
  const copies = useRef<(THREE.Mesh | null)[]>([]), cap = useRef<THREE.Mesh>(null);
  const materials = useMemo(() => {
    const base = new THREE.MeshBasicMaterial({ depthWrite: false, depthTest: false, colorWrite: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, clippingPlanes: [plane] });
    const back = base.clone(); back.side = THREE.BackSide; back.stencilFail = back.stencilZFail = back.stencilZPass = THREE.IncrementWrapStencilOp;
    const front = base.clone(); front.side = THREE.FrontSide; front.stencilFail = front.stencilZFail = front.stencilZPass = THREE.DecrementWrapStencilOp;
    base.dispose(); return { back, front };
  }, [plane]);
  useEffect(() => () => { materials.back.dispose(); materials.front.dispose(); }, [materials]);
  useFrame(() => {
    parts.forEach((p, i) => {
      const source = scene.getObjectByName(p.name);
      if (!source) return;
      source.updateWorldMatrix(true, false);
      for (const copy of [copies.current[i * 2], copies.current[i * 2 + 1]]) {
        if (!copy) continue; copy.matrix.copy(source.matrixWorld); copy.matrixWorldNeedsUpdate = true; copy.visible = !hidden.has(p.id);
      }
    });
    if (cap.current) { cap.current.position.copy(plane.normal).multiplyScalar(-plane.constant); cap.current.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), plane.normal); }
  });
  return <>
    {parts.map((p, i) => <group key={p.id}><mesh ref={m => { copies.current[i * 2] = m; }} geometry={p.mesh.geometry} material={materials.back} matrixAutoUpdate={false} renderOrder={1} /><mesh ref={m => { copies.current[i * 2 + 1] = m; }} geometry={p.mesh.geometry} material={materials.front} matrixAutoUpdate={false} renderOrder={2} /></group>)}
    <mesh ref={cap} renderOrder={3} onAfterRender={renderer => renderer.clearStencil()}>
      <planeGeometry args={[100, 100]} /><meshStandardMaterial color="#f58c55" metalness={.1} roughness={.55} side={THREE.DoubleSide} stencilWrite stencilRef={0} stencilFunc={THREE.NotEqualStencilFunc} stencilFail={THREE.ReplaceStencilOp} stencilZFail={THREE.ReplaceStencilOp} stencilZPass={THREE.ReplaceStencilOp} />
    </mesh>
  </>;
}
