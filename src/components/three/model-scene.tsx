'use client';
import * as THREE from 'three';
import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Edges } from '@react-three/drei';
import { xrayStyle } from '@/lib/render-material';
export type RenderMode = 'realistic' | 'clay' | 'wireframe' | 'xray' | 'edges';
export type MaterialPreset = 'original' | 'steel' | 'aluminum' | 'brass' | 'plastic' | 'carbon';
export type PartInfo = { id: string; name: string; dimensions: number[]; mesh: THREE.Mesh; groups:{id:string;label:string}[] };
const materialColors = { original: '#9fa9ac', steel: '#8b9ea8', aluminum: '#d4dadb', brass: '#bc8c4e', plastic: '#e56e43', carbon: '#242c30' };
export function collectParts(group: THREE.Object3D): PartInfo[] {
  const result: PartInfo[] = [];
  group.updateMatrixWorld(true);
  group.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return;
    object.geometry.computeBoundingBox();
    const dimensions = object.geometry.boundingBox!.getSize(new THREE.Vector3()).multiply(object.getWorldScale(new THREE.Vector3())).toArray();
    const chain:THREE.Object3D[]=[];for(let p:THREE.Object3D|null=object;p&&p!==group;p=p.parent)chain.unshift(p);
    let path='';const groups:{id:string;label:string}[]=[];
    chain.forEach((p,i)=>{path+='/'+(p.parent?.children.indexOf(p)??0);if(i<chain.length-1)groups.push({id:'group'+path,label:p.userData.displayName||p.name||'Subassembly'});});
    // Path IDs survive reloading the SAME revision. Random UUIDs do not.
    result.push({ id: 'part'+path, groups, name: object.userData.displayName ?? (object.name.replace(/_/g, ' ') || `Part ${result.length + 1}`), dimensions, mesh: object });
  });
  return result;
}
export function ModelScene({ parts, selected, hovered, hidden, explode = 0, mode = 'realistic', preset = 'original', playing = false, clipping, onSelect, onHover, onPoint, phaseRef, explodeRef, scale = .045, entrance = true, hoverBlockedUntil, animationSpeed=1 }: {
  parts: PartInfo[]; selected?: string | null; hovered?: string | null; hidden?: Set<string>; explode?: number;
  mode?: RenderMode; preset?: MaterialPreset; playing?: boolean; clipping?: THREE.Plane[];
  animationSpeed?: number;
  onSelect?: (id: string) => void; onHover?: (id: string | null) => void;
  onPoint?: (event: { point: THREE.Vector3; mesh: THREE.Mesh; faceIndex?: number | null; normal?: THREE.Vector3 }) => void;
  phaseRef?: { current: number }; explodeRef?: { current: number }; scale?: number; entrance?: boolean;
  hoverBlockedUntil?: { current: number };
}) {
  const root = useRef<THREE.Group>(null);
  const invalidate = useThree(s => s.invalidate);
  useFrame((_, dt) => { if (root.current && entrance && Math.abs(root.current.scale.x - scale) > .000001) { root.current.scale.setScalar(THREE.MathUtils.damp(root.current.scale.x, scale, 7, Math.min(dt, .05))); invalidate(); } });
  return <group ref={root} scale={entrance ? scale * .9 : scale}>
    {parts.map((part, index) => <ScenePart key={part.id} part={part} index={index} active={selected === part.id || selected==='root' || part.groups.some(g=>g.id===selected)} hovered={hovered === part.id} hidden={hidden?.has(part.id)} explode={explode} mode={mode} preset={preset} playing={playing} animationSpeed={animationSpeed} clipping={clipping} onSelect={onSelect} onHover={onHover} onPoint={onPoint} phaseRef={phaseRef} explodeRef={explodeRef} hoverBlockedUntil={hoverBlockedUntil} />)}
  </group>;
}
function ScenePart({ part, index, active, hovered, hidden, explode, mode, preset, playing, clipping, onSelect, onHover, onPoint, phaseRef, explodeRef, hoverBlockedUntil, animationSpeed }: {
  part: PartInfo; index: number; active: boolean; hovered: boolean; hidden?: boolean; explode: number; mode: RenderMode; preset: MaterialPreset; playing: boolean;
  animationSpeed:number;
  clipping?: THREE.Plane[]; onSelect?: (id: string) => void; onHover?: (id: string | null) => void;
  hoverBlockedUntil?: { current: number };
  onPoint?: (event: { point: THREE.Vector3; mesh: THREE.Mesh; faceIndex?: number | null; normal?: THREE.Vector3 }) => void; phaseRef?: { current: number }; explodeRef?: { current: number };
}) {
  const ref = useRef<THREE.Mesh>(null);
  const mat = useRef<THREE.MeshStandardMaterial>(null);
  const phase = useRef(0);
  const targetPosition=useMemo(()=>new THREE.Vector3(),[]);
  const invalidate = useThree(s => s.invalidate);
  const local = useMemo(() => {
    part.mesh.updateWorldMatrix(true, false);
    const position = new THREE.Vector3(), rotation = new THREE.Quaternion(), scale = new THREE.Vector3();
    part.mesh.matrixWorld.decompose(position, rotation, scale);
    const base = new THREE.Euler().setFromQuaternion(rotation);
    const dir = new THREE.Vector3(...(part.mesh.userData.explode ?? position.clone().normalize().multiplyScalar(45).toArray()));
    if (!dir.lengthSq() && !part.mesh.userData.explode) dir.set(0, 0, index % 2 ? 40 : -40);
    const original = Array.isArray(part.mesh.material) ? part.mesh.material[0] : part.mesh.material;
    return { position, base, scale, dir, original: original as THREE.MeshStandardMaterial, color: (original as THREE.MeshStandardMaterial).color?.clone() ?? new THREE.Color('#a3a6a8') };
  }, [part, index]);
  const color = useMemo(() => mode === 'clay' ? new THREE.Color('#bfc5c1') : preset === 'original' ? local.color : new THREE.Color(materialColors[preset]), [mode, preset, local]);
  useFrame((_, delta) => {
    if (!ref.current) return;
    delta = Math.min(delta, .05);
    if (playing) phase.current += delta * .6 * animationSpeed;
    const target = targetPosition.copy(local.position);
    if (part.mesh.userData.orbitRatio) target.applyAxisAngle(new THREE.Vector3(0, 0, 1), (phaseRef?.current ?? phase.current) * part.mesh.userData.orbitRatio);
    target.addScaledVector(local.dir, explodeRef?.current ?? explode);
    if (explodeRef) ref.current.position.copy(target); else ref.current.position.lerp(target, 1 - Math.exp(-12 * delta));
    const rotation = (phaseRef?.current ?? phase.current) * (part.mesh.userData.gearRatio ?? 0);
    ref.current.rotation.copy(local.base);
    const axis = part.mesh.userData.axis ?? 'z';
    if (axis === 'x') ref.current.rotation.x += rotation; else ref.current.rotation.z += rotation;
    if (mat.current) mat.current.color.lerp(color, 1 - Math.exp(-8 * delta));
    if (playing || ref.current.position.distanceToSquared(target) > .0001 || (mat.current && Math.abs(mat.current.color.r - color.r) + Math.abs(mat.current.color.g - color.g) + Math.abs(mat.current.color.b - color.b) > .003)) invalidate();
  });
  return <mesh ref={ref} name={`cadmium-part:${part.id}`} userData={{ partId: part.id, displayName: part.name, userHidden:!!hidden, selected:active }} geometry={part.mesh.geometry} scale={local.scale} position={local.position} rotation={local.base} visible={!hidden}
    onPointerMove={e => { if (e.buttons || performance.now() < (hoverBlockedUntil?.current ?? 0)) return; e.stopPropagation(); onHover?.(part.id); }} onPointerOut={() => onHover?.(null)}
    onClick={e => { if (e.delta > 3) return; e.stopPropagation(); if (onPoint) onPoint({ point: e.point, mesh: e.object as THREE.Mesh, faceIndex: e.faceIndex, normal: e.face?.normal }); else onSelect?.(part.id); }}>
    {mode === 'xray' ? <meshBasicMaterial {...xrayStyle} color={active ? '#f0bd91' : hovered ? '#a4d5df' : xrayStyle.color} clippingPlanes={clipping} /> : <meshStandardMaterial ref={mat} color={local.color} metalness={mode === 'clay' || preset === 'plastic' ? .05 : preset === 'original' ? local.original.metalness ?? .7 : .87} roughness={mode === 'clay' ? .8 : preset === 'carbon' ? .5 : preset === 'original' ? local.original.roughness ?? .3 : .3}
      map={preset === 'original' && mode === 'realistic' ? local.original.map : null} normalMap={preset === 'original' ? local.original.normalMap : null} roughnessMap={preset === 'original' ? local.original.roughnessMap : null} metalnessMap={preset === 'original' ? local.original.metalnessMap : null} vertexColors={preset === 'original' && Boolean(part.mesh.geometry.attributes.color)}
      wireframe={mode === 'wireframe'} depthWrite clippingPlanes={clipping} clipShadows
      emissive={active ? '#df612e' : hovered ? '#af784a' : '#000000'} emissiveIntensity={active ? .18 : .04} />}
    {/* Highlight the actual surface only. Expanded silhouette meshes are unit-
        dependent and can engulf meter-based GLBs while orbiting or zooming. */}
    {(mode === 'edges' || mode === 'xray') && <Edges threshold={25} color={mode === 'xray' ? '#638e9f' : '#273334'} transparent={mode === 'xray'} opacity={mode === 'xray' ? .18 : 1} depthWrite={mode !== 'xray'} depthTest={mode !== 'xray'} clippingPlanes={clipping} raycast={() => {}} />}
  </mesh>;
}