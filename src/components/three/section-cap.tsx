'use client';
import * as THREE from 'three';
import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { type PartInfo } from './model-scene';

const noRaycast = () => {};
const planeNormal = new THREE.Vector3(0, 0, 1);

// Each component gets an isolated back/front/cap stencil pass. Clear between
// components so overlapping bodies cannot cancel each other's winding counts.
// Caps follow the displayed meshes, not source GLB transforms or guessed names.
export function SectionCap({ parts, plane, hidden, axis, offset, explode }: { parts: PartInfo[]; plane: THREE.Plane; axis: 'x' | 'y' | 'z'; offset: number; hidden: Set<string>; explode: number; scale: number }) {
  const invalidate = useThree(s => s.invalidate);
  // The plane is intentionally mutable. Demand rendering cannot infer changes
  // to its normal/constant from object identity; request a fresh cap transform.
  useEffect(() => { invalidate(); }, [axis, offset, explode, hidden, invalidate]);
  return <>{parts.map((part, index) => <PartCap key={part.id} part={part} plane={plane} hidden={hidden.has(part.id)} order={10 + index * 3} />)}</>;
}

function PartCap({ part, plane, hidden, order }: { part: PartInfo; plane: THREE.Plane; hidden: boolean; order: number }) {
  const scene = useThree(s => s.scene);
  const back = useRef<THREE.Mesh>(null), front = useRef<THREE.Mesh>(null), cap = useRef<THREE.Mesh>(null);
  const source = useRef<THREE.Mesh | null>(null);
  const bounds = useMemo(() => new THREE.Box3(), []), center = useMemo(() => new THREE.Vector3(), []), size = useMemo(() => new THREE.Vector3(), []);
  const materials = useMemo(() => {
    const base = new THREE.MeshBasicMaterial({ depthWrite: false, depthTest: false, colorWrite: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, clippingPlanes: [plane] });
    // Material.clone() also clones clipping planes. Rebind the LIVE plane or
    // stencil masks freeze at the first axis/offset while the model keeps moving.
    const back = base.clone(); back.clippingPlanes = [plane]; back.side = THREE.BackSide; back.stencilFail = back.stencilZFail = back.stencilZPass = THREE.IncrementWrapStencilOp;
    const front = base.clone(); front.clippingPlanes = [plane]; front.side = THREE.FrontSide; front.stencilFail = front.stencilZFail = front.stencilZPass = THREE.DecrementWrapStencilOp;
    base.dispose(); return { back, front };
  }, [plane]);
  useEffect(() => () => { materials.back.dispose(); materials.front.dispose(); }, [materials]);
  useFrame(() => {
    if (!back.current || !front.current || !cap.current) return;
    if (!source.current?.parent) source.current = scene.getObjectByName(`cadmium-part:${part.id}`) as THREE.Mesh ?? null;
    const mesh = source.current;
    let visible = Boolean(mesh) && !hidden;
    for (let object: THREE.Object3D | null = mesh; object; object = object.parent) visible = visible && object.visible;
    if (mesh && visible) {
      mesh.updateWorldMatrix(true, false);
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      bounds.copy(mesh.geometry.boundingBox!).applyMatrix4(mesh.matrixWorld);
      visible = bounds.intersectsPlane(plane);
      if (visible) {
        for (const copy of [back.current, front.current]) { copy.matrix.copy(mesh.matrixWorld); copy.matrixWorldNeedsUpdate = true; }
        // A local, tightly bounded cap instead of a 100 x 100 world-unit sheet.
        plane.projectPoint(bounds.getCenter(center), cap.current.position);
        cap.current.quaternion.setFromUnitVectors(planeNormal, plane.normal);
        cap.current.scale.setScalar(bounds.getSize(size).length() * 1.01);
      }
    }
    back.current.visible = front.current.visible = cap.current.visible = visible;
  });
  return <>
    <mesh ref={back} geometry={part.mesh.geometry} material={materials.back} dispose={null} matrixAutoUpdate={false} renderOrder={order} raycast={noRaycast} frustumCulled={false} onBeforeRender={renderer => renderer.clearStencil()} />
    <mesh ref={front} geometry={part.mesh.geometry} material={materials.front} dispose={null} matrixAutoUpdate={false} renderOrder={order + 1} raycast={noRaycast} frustumCulled={false} />
    <mesh ref={cap} name={`section-cap:${part.id}`} renderOrder={order + 2} raycast={noRaycast} frustumCulled={false}
      onBeforeRender={renderer => {
        // Fail closed if an embedding renderer ever supplies a target without
        // stencil. Never show a naked cap rectangle across the model/background.
        const target = renderer.getRenderTarget();
        (cap.current!.material as THREE.Material).colorWrite = target ? target.stencilBuffer : Boolean(renderer.getContext().getContextAttributes()?.stencil);
      }} onAfterRender={renderer => renderer.clearStencil()}>
      <planeGeometry args={[1, 1]} />
      <meshStandardMaterial color="#e99560" metalness={.12} roughness={.7} side={THREE.DoubleSide} depthTest depthWrite
        stencilWrite stencilRef={0} stencilFunc={THREE.NotEqualStencilFunc} stencilFail={THREE.ReplaceStencilOp} stencilZFail={THREE.ReplaceStencilOp} stencilZPass={THREE.ReplaceStencilOp} />
    </mesh>
  </>;
}
