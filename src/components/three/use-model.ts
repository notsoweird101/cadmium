'use client';
import { useEffect, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { collectParts, type PartInfo } from './model-scene';
export function useModel(url: string | null) {
  const [parts, setParts] = useState<PartInfo[]>([]), [progress, setProgress] = useState(0), [error, setError] = useState('');
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController(); let model: THREE.Object3D | null = null;
    setParts([]); setError(''); setProgress(0);
    async function load() {
      const response = await fetch(url!, { signal: controller.signal });
      if (!response.ok) throw new Error('This model could not be loaded. It may be private or no longer available.');
      const total = Number(response.headers.get('Content-Length') ?? 0), reader = response.body?.getReader();
      let bytes: ArrayBuffer;
      if (reader) {
        const chunks: Uint8Array[] = []; let received = 0;
        while (true) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); received += value.length; if (total) setProgress(Math.min(90, received / total * 90)); }
        const all = new Uint8Array(received); let offset = 0; chunks.forEach(chunk => { all.set(chunk, offset); offset += chunk.length; }); bytes = all.buffer;
      } else bytes = await response.arrayBuffer();
      const draco = new DRACOLoader().setDecoderPath('/draco/');
      const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco);
      try { const gltf = await loader.parseAsync(bytes, ''); model = gltf.scene; if (!controller.signal.aborted) { setParts(collectParts(model)); setProgress(100); } } finally { draco.dispose(); }
    }
    load().catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => { controller.abort(); model?.traverse(o => { if (o instanceof THREE.Mesh) { o.geometry.dispose(); (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m.dispose()); } }); };
  }, [url]);
  return { parts, progress, error };
}