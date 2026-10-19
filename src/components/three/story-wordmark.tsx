'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Text } from '@react-three/drei';
import { useFrame } from '@react-three/fiber';
import type { StoryState } from '../landing';
// Three draws: Troika SDF outline, sampled outline points, instanced connector planes.
export function StoryWordmark({ state }: { state: React.RefObject<StoryState> }) {
  const root = useRef<THREE.Group>(null), lines = useRef<THREE.InstancedMesh>(null);
  const started = useRef(performance.now()), reveal = useMemo(() => new THREE.Uniform(0), []);
  const [points, setPoints] = useState<THREE.Vector3[]>([]);
  const material = useMemo(() => {
    const m = new THREE.MeshBasicMaterial({ transparent: true, color: '#81927c', depthWrite: false });
    m.onBeforeCompile = shader => {
      shader.uniforms.uReveal = reveal;
      shader.vertexShader = 'varying vec2 vCaptionUv;\n' + shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\nvCaptionUv = uv;');
      shader.fragmentShader = 'uniform float uReveal; varying vec2 vCaptionUv;\n' + shader.fragmentShader.replace('#include <dithering_fragment>', '#include <dithering_fragment>\nfloat stepped = floor(vCaptionUv.x * 48.0) / 48.0; gl_FragColor.a *= smoothstep(stepped - 0.02, stepped + 0.02, uReveal);');
    };
    m.customProgramCacheKey = () => 'cadmium-stepped-outline-v1'; return m;
  }, [reveal]);
  useEffect(() => {
    let alive = true;
    document.fonts.load('100px Space').then(() => {
      if (!alive) return;
      const canvas = document.createElement('canvas'); canvas.width = 900; canvas.height = 180;
      const ctx = canvas.getContext('2d')!; ctx.font = '100px Space'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff'; ctx.fillText('CADmium', 450, 90);
      const pixels = ctx.getImageData(0, 0, 900, 180).data, sampled: THREE.Vector3[] = [];
      for (let y = 5; y < 175; y += 3) for (let x = 5; x < 895; x += 3) {
        const index = (y * 900 + x) * 4 + 3;
        if (pixels[index] > 180 && [index-12,index+12,index-900*12,index+900*12].some(i => pixels[i] < 30)) sampled.push(new THREE.Vector3((x-450)*.0145, (90-y)*.0145, .01));
      }
      setPoints(sampled.filter((_, i) => i % 3 === 0).slice(0, 260));
    });
    return () => { alive = false; material.dispose(); };
  }, [material]);
  const geometry = useMemo(() => new THREE.BufferGeometry().setFromPoints(points), [points]);
  const pairs = useMemo(() => points.flatMap((p, i) => { let nearest = -1, distance = .19; for (let j = i + 1; j < points.length; j++) { const d = p.distanceTo(points[j]); if (d < distance) { distance = d; nearest = j; } } return nearest < 0 ? [] : [[p, points[nearest]]]; }), [points]);
  useEffect(() => { if (!lines.current) return; const dummy = new THREE.Object3D(); pairs.forEach(([a,b], i) => { dummy.position.copy(a).add(b).multiplyScalar(.5); dummy.rotation.z = Math.atan2(b.y-a.y,b.x-a.x); dummy.scale.set(a.distanceTo(b), .005, 1); dummy.updateMatrix(); lines.current!.setMatrixAt(i,dummy.matrix); }); lines.current.instanceMatrix.needsUpdate = true; }, [pairs]);
  useFrame(() => { const s = state.current; reveal.value = s.reduced ? 1 : Math.min(1, (performance.now()-started.current)/2400) * (1-THREE.MathUtils.smoothstep(s.progress,.06,.15)); if (s.progress > .95) reveal.value = 1; if (root.current) root.current.visible = !s.mobile && (s.progress < .15 || s.progress > .95); });
  return <group ref={root} position={[3.3,4.4,-4]}><Text font="/fonts/SpaceGrotesk-Regular.ttf" fontSize={1.45} anchorX="center" anchorY="middle" material={material} fillOpacity={.01} strokeWidth={.006} strokeColor="#81927c" strokeOpacity={.22}>CADmium</Text><points geometry={geometry}><pointsMaterial size={.018} color="#94a47d" transparent opacity={.25} depthWrite={false} /></points><instancedMesh ref={lines} args={[undefined, undefined, pairs.length]}><planeGeometry /><meshBasicMaterial color="#81916c" transparent opacity={.12} depthWrite={false} /></instancedMesh></group>;
}