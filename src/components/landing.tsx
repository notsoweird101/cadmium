'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import Lenis from 'lenis';
import { ArrowDown, ArrowUpRight, ArrowRight, Plus, X, Menu, MoveUpRight, VolumeX, MousePointer2, RotateCcw, Box, ChevronRight } from 'lucide-react';
import { Brand } from './brand';
import { useApp } from './providers';
import { AccountNav } from './account-nav';
import {ContinueViewing} from './workspace-tools';
const StoryScene = dynamic(() => import('./three/story-scene'), { ssr: false });
export type StoryState = { progress: number; velocity: number; menu: number; reduced: boolean; mobile: boolean; pointer: { x: number; y: number } };
const chapters = ['Introduction', 'Precision', 'Assembly', 'Inspection', 'Motion', 'Your next idea'];
export default function Landing() {
  const root = useRef<HTMLDivElement>(null), lenis = useRef<Lenis | null>(null);
  const state = useRef<StoryState>({ progress: 0, velocity: 0, menu: 0, reduced: false, mobile: false, pointer: { x: 0, y: 0 } });
  const [chapter, setChapter] = useState(0), [menu, setMenu] = useState(false), [ready, setReady] = useState(false), [loop, setLoop] = useState(false);
  const loopRef = useRef(loop), menuRef = useRef<HTMLElement>(null), menuTrigger = useRef<HTMLButtonElement>(null);
  const { user } = useApp();
  useEffect(() => { loopRef.current = loop; }, [loop]);
  useEffect(() => {
    gsap.registerPlugin(ScrollTrigger);
    const reduceQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    state.current.reduced = reduceQuery.matches; state.current.mobile = window.innerWidth < 768;
    const smooth = new Lenis({ duration: 1.05, smoothWheel: !state.current.reduced, syncTouch: false }); lenis.current = smooth;
    smooth.on('scroll', ScrollTrigger.update);
    const ticker = (time: number) => smooth.raf(time * 1000); gsap.ticker.add(ticker); gsap.ticker.lagSmoothing(0);
    // One scrubbed master timeline; Lenis is the sole scroll-smoothing layer.
    const timeline = gsap.timeline({ scrollTrigger: { trigger: root.current, start: 'top top', end: 'bottom bottom', scrub: true,
      onUpdate: self => { state.current.velocity = self.getVelocity(); setChapter(Math.min(5, Math.floor(self.progress * 6))); if (self.progress >= .9999 && loopRef.current && !reduceQuery.matches) smooth.scrollTo(0, { immediate: true, force: true }); },
    } });
    timeline.to(state.current, { progress: 1, duration: 1, ease: 'none' });
    const pointer = (e: PointerEvent) => { state.current.pointer.x = e.clientX / window.innerWidth * 2 - 1; state.current.pointer.y = e.clientY / window.innerHeight * 2 - 1; };
    window.addEventListener('pointermove', pointer);
    const resize = () => { state.current.mobile = window.innerWidth < 768; ScrollTrigger.refresh(); }; window.addEventListener('resize', resize);
    return () => { timeline.scrollTrigger?.kill(); timeline.kill(); smooth.destroy(); gsap.ticker.remove(ticker); window.removeEventListener('pointermove', pointer); window.removeEventListener('resize', resize); };
  }, []);
  useEffect(() => {
    const tween = gsap.to(state.current, { menu: menu ? 1 : 0, duration: .65, ease: 'power3.out' });
    let frame = 0;
    if (menu) { lenis.current?.stop(); frame = requestAnimationFrame(() => { const links = menuRef.current?.querySelectorAll<HTMLElement>('.overlay-menu-link'); if (!links?.length) return; links[0].focus(); gsap.fromTo(links, { y: 35, opacity: 0 }, { y: 0, opacity: 1, stagger: .07, duration: .5 }); }); } else { lenis.current?.start(); }
    return () => { cancelAnimationFrame(frame); tween.kill(); };
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMenu(false); menuTrigger.current?.focus(); }
      if (event.key === 'Tab') { const items = menuRef.current?.querySelectorAll<HTMLElement>('a,button'); if (!items?.length) return; const first = items[0], last = items[items.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } }
    }; document.addEventListener('keydown', keydown); return () => document.removeEventListener('keydown', keydown);
  }, [menu]);
  function goTo(i: number) { setMenu(false); lenis.current?.scrollTo(`#chapter-${i}`, { offset: 0 }); }
  return <div className="landing" ref={root}>
    <a className="skip-link" href="/explore">Skip the story and explore models</a>
    <div className="story-canvas" aria-hidden="true"><img className={`hero-poster ${ready ? 'loaded' : ''}`} src="/images/planetary-gearbox.png" alt="" fetchPriority="high" /><StoryScene state={state} onReady={() => setReady(true)} /></div>
    <div className="story-grain" aria-hidden="true" />
    <header className="landing-header"><Brand /><nav aria-label="Main navigation"><Link href="/explore">Explore models <ArrowUpRight size={14} /></Link><Link href="/upload">For the makers <Plus size={14} /></Link></nav><div className="landing-header-right"><AccountNav/><span /><button ref={menuTrigger} aria-label={menu ? 'Close menu' : 'Open menu'} aria-expanded={menu} onClick={() => setMenu(!menu)}>{menu ? <X size={22} /> : <Menu size={22} />}</button></div></header>
    <div className="chapter-rail" aria-label="Story chapters">{chapters.map((name, i) => <button key={name} aria-label={`Go to ${name}`} aria-current={chapter === i ? 'step' : undefined} className={chapter === i ? 'active' : ''} onClick={() => goTo(i)}><span>{String(i + 1).padStart(2, '0')}</span><i /><span className="rail-tooltip">{name}</span></button>)}</div>
    <main className={menu ? 'story-content menu-hidden' : 'story-content'} inert={menu || undefined}>
      <section className="story-chapter hero-chapter" id="chapter-0">
        <div className="hero-copy"><ContinueViewing/><div className="eyebrow"><span className="status-spark">✳</span> A NEW PERSPECTIVE ON MAKING</div><h1>Engineering,<br /><span>unfolded.</span></h1><p>There’s more to every model.<br />Get closer. Look deeper. See how it all fits.</p><div className="hero-actions"><Link className="button primary" href="/explore">Explore the models <ArrowUpRight size={19} /></Link><button className="text-button" onClick={() => goTo(1)}>Enter the story <ArrowDown size={16} /></button></div><div className="hero-meta"><span className="live-dot" /> REAL PARTS. REAL-TIME. RIGHT HERE.</div></div>
        <div className="hero-object-label"><span className="label-cross">+</span><div><span className="mono">FIG. 001 — PLANETARY GEARBOX</span><span>Many parts. One beautiful idea.</span></div><svg width="120" height="45" viewBox="0 0 120 45"><path d="M0 44h60l50-40" stroke="currentColor" fill="none"/><circle cx="112" cy="3" r="2" fill="currentColor"/></svg></div>
        <div className="hero-side-caption mono">DESIGNED TO MOVE YOU · EST. 2026</div>
        <div className="hero-bottom"><button className="scroll-prompt" onClick={() => goTo(1)}><span className="scroll-arrow"><ArrowDown size={20} /></span><span>SCROLL TO DISCOVER<br /><small>A story in six dimensions</small></span></button><div className="hero-bottom-note"><span>From the smallest detail</span><span>to the bigger picture. <ArrowUpRight size={15} /></span></div><span className="hero-counter mono">01 <span>/ 06</span></span></div>
        <span className="sr-only">CADmium. Interactive 3D CAD viewing platform.</span>
      </section>
      <section className="story-chapter detail-chapter" id="chapter-1"><div className="chapter-copy"><div className="eyebrow"><span className="chapter-number">01 /</span> PRECISION</div><h2>Small details.<br /><span>Extraordinary<br />possibilities.</span></h2><p>A curve. A tooth. A fraction of a millimeter.<br />The closer you look, the more there is to discover.</p><div className="chapter-stat"><strong>20°</strong><div>PRESSURE ANGLE<br /><span>Precision begins at the edge.</span></div></div></div><div className="technical-caption mono">INVOLUTE PROFILE<br />MODULE 2.00 MM <span>+</span></div></section>
      <section className="story-chapter assembly-chapter" id="chapter-2"><div className="chapter-copy"><div className="eyebrow"><span className="chapter-number">02 /</span> ASSEMBLY</div><h2>Nothing works<br /><span>in isolation.</span></h2><p>Pull an idea apart to understand what holds it together.<br />Every component has a part to play.</p><Link className="text-button" href="/model/planetary-gearbox">Take the controls <ArrowUpRight size={18} /></Link><div className="assembly-legend"><div><i />01 <span>Annulus</span><small>60 TEETH</small></div><div><i />02 <span>Sun gear</span><small>24 TEETH</small></div><div><i />03 <span>Planet gears</span><small>3 × 18 TEETH</small></div></div></div><span className="chapter-watermark">TOGETHER.</span></section>
      <section className="story-chapter inspection-chapter" id="chapter-3"><div className="chapter-copy"><div className="eyebrow"><span className="chapter-number">03 /</span> INSPECTION</div><h2>Go beneath<br /><span>the surface.</span></h2><p>Some of the best thinking is hidden inside.<br />Section a model. Uncover the invisible.</p><div className="inspection-note"><ScissorMark /><div>LIVE SECTION ANALYSIS<span>Cut through complexity, not corners.</span></div></div></div><div className="section-caption mono">SECTION A—A <span className="orange-line" /></div></section>
      <section className="story-chapter motion-chapter" id="chapter-4"><div className="chapter-copy"><div className="eyebrow"><span className="chapter-number">04 /</span> MOTION</div><h2>A little input.<br /><span>A new kind<br />of momentum.</span></h2><p>Ideas aren’t meant to stand still.<br />Drag the mechanism. Set something in motion.</p><div className="drag-hint"><MousePointer2 size={17} /><span>DRAG & RELEASE THE GEARS</span><ArrowRight size={17} /></div></div></section>
      <section className="story-chapter cta-chapter" id="chapter-5"><div className="chapter-copy"><div className="eyebrow"><span className="status-spark">✳</span> THIS IS JUST THE BEGINNING</div><h2>Your next idea.<br /><span>A whole new<br />dimension.</span></h2><p>A space for curious minds and things worth making.<br />Your browser is all you need.</p><div className="hero-actions"><Link href="/explore" className="button primary">Explore models <ArrowUpRight size={19} /></Link><Link href="/upload" className="button secondary">Upload yours <Plus size={18} /></Link></div><Link className="wireless-finale-link" href="/model/14d126ff-2066-402c-acd1-bd3c71f4215e">Wireless power bank · 755 components ↗</Link><div className="supported-formats mono">STEP <span>·</span> STL <span>·</span> GLB <span>·</span> OBJ <span>·</span> AND MORE</div></div><footer className="story-footer"><Brand /><span>Independent thinking. Shared possibilities.</span><button onClick={() => setLoop(!loop)}>Story loop <span className={`loop-indicator ${loop ? 'on' : ''}`}>{loop ? 'ON' : 'OFF'}</span></button><Link href="/legal">Privacy & terms <ArrowUpRight size={12} /></Link><span>© 2026 CADmium</span></footer></section>
      <div className="loop-chapter" aria-hidden="true"><span className="eyebrow">EVERY END IS A NEW PERSPECTIVE</span><h2>Engineering, unfolded.</h2><button className="text-button" tabIndex={-1} onClick={() => lenis.current?.scrollTo(0, { immediate: true })}><RotateCcw size={16} /> Back to the beginning</button></div>
    </main>
    {menu && <nav ref={menuRef} className="overlay-menu" role="dialog" aria-modal="true" aria-label="Site menu"><div className="menu-index mono">A DIFFERENT PERSPECTIVE.</div><div className="menu-links">{[['Explore models','/explore'],['Your workspace','/dashboard'],['Upload a model','/upload'],user ? ['Profile settings','/settings'] : ['Sign in','/sign-in']].map(([label, href], i) => <Link className="overlay-menu-link" key={href} href={href}><span className="mono">0{i + 1}</span>{label}<ArrowUpRight strokeWidth={1} /></Link>)}</div><div className="menu-bottom"><span>For the things we make.<br />And the people who make them.</span><button className="text-button" onClick={() => { setMenu(false); menuTrigger.current?.focus(); }}>Return to the story <X size={17} /></button></div></nav>}
    {!ready && <div className="hero-loading" role="status"><span className="live-dot" /> ASSEMBLING YOUR PERSPECTIVE</div>}
  </div>;
}
function ScissorMark() { return <svg width="30" height="30" viewBox="0 0 30 30" fill="none"><path d="M3 24 24 3M3 15l12 12M15 3l12 12M5 28 28 5" stroke="#ed8757" /><path d="M1 1h28v28H1z" stroke="#ed8757" strokeOpacity=".3" /></svg>; }