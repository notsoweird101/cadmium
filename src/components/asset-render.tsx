'use client';
import dynamic from 'next/dynamic';
import type { SampleKind } from '@/lib/catalog';
const Preview = dynamic(() => import('./three/preview'), { ssr: false });
export default function AssetRender({ kind }: { kind: SampleKind }) { return <div style={{ width: '100vw', height: '100vh' }}><Preview kind={kind} /></div>; }