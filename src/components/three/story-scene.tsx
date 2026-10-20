'use client';
import { useMemo, useRef, useEffect, useState, useCallback, Suspense, Component } from 'react';
import * as THREE from 'three';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Text, Html } from '@react-three/drei';
import { EffectComposer, Bloom, Noise, Vignette } from '@react-three/postprocessing';
import { Effect, BlendFunction } from 'postprocessing';
import { Studio } from './studio';
import { buildSample } from '@/lib/geometry';
import { ModelScene, collectParts } from './model-scene';
import { SectionCap } from './section-cap';
import { StoryWordmark } from './story-wordmark';
import type { StoryState } from '../landing';
import { WirelessFinale } from './wireless-finale';

const smooth = (a: number, b: number, x: number) => THREE.MathUtils.smoothstep(x, a, b);
class FinaleBoundary extends Component<{children:React.ReactNode},{failed:boolean}>{
  state={failed:false};
  static getDerivedStateFromError(){return{failed:true};}
  render(){return this.state.failed?null:this.props.children;}
}
class MenuEffect extends Effect {
  constructor() { super('MenuDefocus', `uniform float amount; void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) { if(amount<0.001){outputColor=inputColor;return;} vec3 sum = inputColor.rgb; for(int i=0; i<8; i++){float a=float(i)*0.785398;sum+=texture2D(inputBuffer,uv+vec2(cos(a),sin(a))*0.012*amount).rgb;} vec3 blurred=sum/9.; outputColor=vec4(mix(inputColor.rgb,blurred,amount)*(1.-amount*.84),inputColor.a); }`, { blendFunction: BlendFunction.NORMAL, uniforms: new Map([['amount', new THREE.Uniform(0)]]) }); }
}
function Story({ state, onReady, software }: { state: React.RefObject<StoryState>; onReady: () => void; software: boolean }) {
  const gear = useMemo(() => buildSample('planetary'), []), pair = useMemo(() => buildSample('spur'), []);
  const parts = useMemo(() => collectParts(gear), [gear]), spurParts = useMemo(() => collectParts(pair), [pair]);
  const assembly = useRef<THREE.Group>(null), train = useRef<THREE.Group>(null), primary = useRef<THREE.Group>(null);
  const phase = useRef(0), spin = useRef(0), drag = useRef({ active: false, lastX: 0, time: 0, velocity: 0 });
  const { camera, gl, size, setFrameloop,invalidate } = useThree();
  useEffect(()=>{const visibility=()=>{setFrameloop(document.hidden?'never':state.current.reduced?'demand':'always');if(!document.hidden)invalidate();};document.addEventListener('visibilitychange',visibility);return()=>document.removeEventListener('visibilitychange',visibility);},[state,setFrameloop,invalidate]);
  const explode = useRef(.48), heroPhase = useRef(0);
  const [sectionActive, setSectionActive] = useState(false);
  const [loadFinale,setLoadFinale]=useState(false);
  const finaleReady=useRef(false);
  const onFinaleReady=useCallback(()=>{finaleReady.current=true;},[]);
  const [mobileTier, setMobileTier] = useState(false);
  const plane = useMemo(() => new THREE.Plane(new THREE.Vector3(-1, 0, 0), 5), []);
  const menuEffect = useMemo(() => new MenuEffect(), []);
  // Explicit Catmull-Rom fallback; no claim of Blender-authored camera or baked assets.
  const cameraPath = useMemo(() => new THREE.CatmullRomCurve3([[0,1,16],[1.3,.3,10.5],[0,1,18],[0,1,16],[0,1,16],[0,1,17],[0,1,16]].map(p => new THREE.Vector3(...p))), []);
  const targetPath = useMemo(() => new THREE.CatmullRomCurve3([[0,0,0],[1.2,.4,0],[.2,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,0]].map(p => new THREE.Vector3(...p))), []);
  const framePosition = useMemo(() => new THREE.Vector3(), []), look = useMemo(() => new THREE.Vector3(), []), parallax = useRef(new THREE.Vector2());
  useEffect(() => { gl.localClippingEnabled = true; gl.toneMappingExposure = .65; setMobileTier(size.width < 768); onReady(); }, [gl, onReady, size.width]);
  useFrame((_, dt) => {
    dt = Math.min(dt, .05);
    const s = state.current, p = s.reduced ? 0 : s.progress;
    const mobile = size.width < 768;
    cameraPath.getPointAt(p, framePosition); targetPath.getPointAt(p, look);
    if (mobile) { framePosition.z *= 1.42; look.x = 1.5; }
    if (!s.reduced) parallax.current.lerp(new THREE.Vector2(s.pointer.x * .22, -s.pointer.y * .17), 1 - Math.exp(-10 * dt));
    framePosition.x += parallax.current.x; framePosition.y += parallax.current.y;
    camera.position.copy(framePosition); camera.lookAt(look);
    menuEffect.uniforms.get('amount')!.value = s.menu;
    spin.current *= Math.exp(-2.2 * dt); if (!drag.current.active) phase.current += (Math.min(3, Math.abs(s.velocity) * .0004) + spin.current) * dt;
    if(p>.56&&!loadFinale)setLoadFinale(true);
    // Keep the gears on screen until the real uploaded assembly is ready.
    // Then translate both in/out through an overlap interval, not a hard hide.
    const handoff=finaleReady.current?smooth(.78,.89,p):0;
    const motion = p > .62 && handoff<1;
    if (train.current) { train.current.visible = motion; train.current.position.set((mobile ? 1.5 : 3.4)-handoff*18, mobile ? -1.5 : -.1, -handoff*3); }
    if (assembly.current) assembly.current.visible = p<=.62;
    const expansion = .48 + .52 * smooth(.25,.39,p) * (1 - smooth(.45,.53,p)); explode.current = expansion;
    heroPhase.current = s.reduced ? 0 : Math.sin(performance.now() * .0001) * .12;
    if (primary.current) { primary.current.position.set(mobile ? 1.5 : 3.5, mobile ? -3.7 : -.5, -1); primary.current.rotation.set(-.82 + .12 * Math.sin(p * Math.PI * 2), -.5, -.35 + .1 * Math.sin(p * Math.PI * 2)); }
    const inSection = p > .48 && p < .64;
    if (inSection !== sectionActive) setSectionActive(inSection);
    plane.constant = 6.5 - smooth(.49,.63,p) * 6;
    s.velocity *= Math.exp(-3.7 * dt);
  });
  const onDown = (e: { clientX: number; pointerId: number; target: EventTarget | null; stopPropagation: () => void }) => { if (state.current.progress < .62 || state.current.progress > .89) return; e.stopPropagation(); drag.current = { active: true, lastX: e.clientX, time: performance.now(), velocity: 0 }; (e.target as HTMLElement)?.setPointerCapture?.(e.pointerId); };
  return <>
    <Studio warm />
    <group ref={primary} position={[3.5,-.15,0]} rotation={[-.5,-.4,-.32]}>
      <group ref={assembly}><ModelScene parts={parts} scale={.037} explodeRef={explode} phaseRef={heroPhase} clipping={sectionActive ? [plane] : undefined} entrance={false} /></group>
    </group>
    {sectionActive && <SectionCap parts={parts} plane={plane} axis="x" offset={plane.constant} hidden={new Set()} explode={explode.current} scale={.037} />}
    <group ref={train} position={[3.4,-.1,0]} rotation={[-.2,.25,.08]} onPointerDown={onDown} onPointerMove={e => { if (!drag.current.active) return; e.stopPropagation(); const delta = e.clientX - drag.current.lastX; const elapsed = Math.max(8, performance.now() - drag.current.time); phase.current += delta * .015; spin.current = delta / elapsed * 7; drag.current.lastX = e.clientX; drag.current.time = performance.now(); }} onPointerUp={e => { drag.current.active = false; (e.target as HTMLElement)?.releasePointerCapture?.(e.pointerId); }} onPointerCancel={() => { drag.current.active = false; }}>
      <ModelScene parts={spurParts} scale={.052} phaseRef={phase} entrance={false} />
    </group>
    <DraftingHalo state={state} />
    {loadFinale&&<FinaleBoundary><Suspense fallback={null}><WirelessFinale state={state} onReady={onFinaleReady}/></Suspense></FinaleBoundary>}
    <Dust state={state} />
    <Suspense fallback={null}><StoryWordmark state={state} /></Suspense>
    {/* Canvas stencil alone is insufficient: the composer renders into its own
        target. Without a stencil attachment the cap becomes a solid sheet. */}
    {!software && <EffectComposer multisampling={0} stencilBuffer>{!mobileTier && <Bloom intensity={.15} luminanceThreshold={2} mipmapBlur />}<Noise opacity={mobileTier ? 0 : .009} /><Vignette eskil={false} offset={.25} darkness={.4} /><primitive object={menuEffect} /></EffectComposer>}
  </>;
}
function DraftingHalo({ state }: { state: React.RefObject<StoryState> }) {
  const group = useRef<THREE.Group>(null);
  const geometry = useMemo(() => {
    const positions: number[] = [];
    for (const radius of [3.9,4.05,5.1]) for (let i = 0; i < 180; i++) { if (radius === 5.1 && i % 3 !== 0) continue; const a = i / 180 * Math.PI * 2, b = (i + .75) / 180 * Math.PI * 2; positions.push(Math.cos(a)*radius,Math.sin(a)*radius,0,Math.cos(b)*radius,Math.sin(b)*radius,0); }
    for (let i = 0; i < 72; i++) { const a = i * Math.PI / 36; positions.push(Math.cos(a)*4.08,Math.sin(a)*4.08,0,Math.cos(a)*(i%6===0?4.26:4.15),Math.sin(a)*(i%6===0?4.26:4.15),0); }
    return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  }, []);
  useFrame(() => { if (group.current) { group.current.position.x = state.current.mobile ? 1.5 : 3.5; group.current.position.y = state.current.mobile ? -1.7 : -.15; group.current.rotation.z = state.current.progress * .6; } });
  return <group ref={group} position={[3.5,-.15,-3]}><lineSegments geometry={geometry}><lineBasicMaterial color="#607573" transparent opacity={.24} /></lineSegments></group>;
}
function Dust({ state }: { state: React.RefObject<StoryState> }) {
  const material = useRef<THREE.ShaderMaterial>(null);
  const geometry = useMemo(() => { let seed = 187; const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }; const coords = new Float32Array(1600 * 3); for (let i = 0; i < coords.length; i++) coords[i] = (rand() - .5) * (i%3 === 2 ? 22 : 30); return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(coords, 3)); }, []);
  useFrame(() => { if (!material.current) return; const s = state.current, amount = smooth(.06,.15,s.progress) * (1 - smooth(.25,.33,s.progress)); material.current.uniforms.uAmount.value = .014 + amount * .55; material.current.uniforms.uFocus.value = 9 + s.progress * 17; geometry.setDrawRange(0, s.mobile ? 180 : 1600); });
  return <points geometry={geometry}><shaderMaterial ref={material} transparent depthWrite={false} blending={THREE.AdditiveBlending} uniforms={{ uAmount: { value: .08 }, uFocus: { value: 14 } }} vertexShader={`uniform float uFocus; varying float vBlur; void main(){vec4 mv=modelViewMatrix*vec4(position,1.);vBlur=clamp(abs(-mv.z-uFocus)*.14,0.,1.);gl_PointSize=(1.8+vBlur*12.)*(12./max(-mv.z,1.));gl_Position=projectionMatrix*mv;}`} fragmentShader={`uniform float uAmount; varying float vBlur; void main(){float d=length(gl_PointCoord-.5)*2.;float alpha=pow(max(0.,1.-d),1.+vBlur*2.)*uAmount*(1.-vBlur*.65);gl_FragColor=vec4(.76,.66,.48,alpha);}`} /></points>;
}
export default function StoryScene({ state, onReady }: { state: React.RefObject<StoryState>; onReady: () => void }) {
  const [software, setSoftware] = useState(true), [reduced, setReduced] = useState(false);
  useEffect(() => { setReduced(window.matchMedia('(prefers-reduced-motion: reduce)').matches); }, []);
  return <Canvas dpr={[1, 1.7]} frameloop={reduced ? 'demand' : 'always'} camera={{ position: [0,1,16], fov: 36 }} gl={{ antialias: true, alpha: true, stencil: true }} onCreated={({ gl, setDpr }) => { const context = gl.getContext(); const debug = context.getExtension('WEBGL_debug_renderer_info'); const renderer = debug ? String(context.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : ''; const low = /swiftshader|llvmpipe|software/i.test(renderer); setSoftware(low); if (low) setDpr(.65); }} fallback={<StaticFallback onReady={onReady} />}><Suspense fallback={null}><Story state={state} onReady={onReady} software={software} /></Suspense></Canvas>;
}
function StaticFallback({ onReady }: { onReady: () => void }) { useEffect(onReady, [onReady]); return <div className="story-static"><img src="/images/planetary-gearbox.png" alt="" /><p>Static preview · WebGL is unavailable in this browser.</p></div>; }