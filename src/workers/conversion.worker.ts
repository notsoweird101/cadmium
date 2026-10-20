/// <reference lib="webworker" />
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { WebIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, prune, meshopt } from '@gltf-transform/functions';
import { DOMParser } from 'linkedom/worker';
import { validateSignature, validateFile, extensionOf } from '../lib/file-validation';
import { inspectGroup } from '../lib/geometry';
import { validateSources, type SourceInput } from '../lib/assembly-input';
import { placeAssemblySource, centerAssembly } from '../lib/assembly-geometry';
// 3MF is XML inside ZIP. DOMParser is provided in workers; no renderer on the UI thread.
Object.assign(globalThis, { DOMParser });
const worker = self as unknown as DedicatedWorkerGlobalScope;
type CADMesh = { name: string; color?: number[]; attributes: { position: { array: number[] }; normal?: { array: number[] } }; index: { array: number[] } };
type CADNode = { name: string; meshes: number[]; children: CADNode[] };
function cadConvert(buffer: ArrayBuffer, ext: string): Promise<THREE.Group> {
  return new Promise((resolve, reject) => {
    const cad = new Worker('/cad-import.worker.js');
    cad.onerror = () => { cad.terminate(); reject(new Error('Could not load the local OpenCascade engine.')); };
    cad.onmessage = ({ data }) => {
      if (data.type === 'progress') worker.postMessage(data);
      if (data.type === 'error') { cad.terminate(); reject(new Error(data.message)); }
      if (data.type === 'result') {
        const meshes = data.result.meshes.map((mesh: CADMesh, i: number) => {
          const geometry = new THREE.BufferGeometry(); geometry.setAttribute('position', new THREE.Float32BufferAttribute(mesh.attributes.position.array, 3)); geometry.setIndex(mesh.index.array);
          if (mesh.attributes.normal) geometry.setAttribute('normal', new THREE.Float32BufferAttribute(mesh.attributes.normal.array, 3)); else geometry.computeVertexNormals();
          const color = mesh.color ? new THREE.Color().setRGB(...mesh.color as [number, number, number]) : new THREE.Color('#a3b0b1');
          const result = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, metalness: .65, roughness: .35 })); result.name = mesh.name || `CAD part ${i + 1}`; return result;
        });
        const visit = (node: CADNode): THREE.Group => { const group = new THREE.Group(); group.name = node.name || 'Assembly'; (node.meshes ?? []).forEach(i => group.add(meshes[i])); (node.children ?? []).forEach(child => group.add(visit(child))); return group; };
        const group = visit(data.result.root); cad.terminate(); resolve(group);
      }
    };
    cad.postMessage({ buffer, ext }, [buffer]);
  });
}
type ConversionSource = SourceInput & { buffer: ArrayBuffer };
worker.onmessage = async ({ data }: MessageEvent<{ buffer: ArrayBuffer; filename: string; unit: string; files?: ConversionSource[] }>) => {
  try {
    const inputs = data.files ?? [{ buffer: data.buffer, name: data.filename, size: data.buffer.byteLength, unit: data.unit, translation: [0,0,0], rotation: [0,0,0] } as ConversionSource];
    const sources = validateSources(inputs);
    worker.postMessage({ type: 'progress', progress: 8, stage: 'Checking file and geometry' });
    const group = new THREE.Group(); group.name = inputs.length > 1 ? 'Multi-file assembly' : inputs[0].name.replace(/\.[^.]+$/, '');
    for (let sourceIndex = 0; sourceIndex < inputs.length; sourceIndex++) {
    const { buffer } = inputs[sourceIndex], input = sources[sourceIndex], filename = input.name, unit = input.unit, ext = extensionOf(filename);
    validateFile(filename, buffer.byteLength); validateSignature(ext, new Uint8Array(buffer).subarray(0, 65536), buffer.byteLength);
    if (ext === 'F3D') throw new Error('F3D needs Autodesk cloud conversion before local model preparation.');
    worker.postMessage({ type: 'progress', progress: 10 + 45 * sourceIndex / inputs.length, stage: `Converting ${sourceIndex + 1}/${inputs.length}: ${filename}` });
    const manager = new THREE.LoadingManager();
    manager.setURLModifier(url => { if (url.startsWith('data:') || url.startsWith('blob:')) return url; throw new Error('This model references external files. Pack textures and buffers into one GLB, or upload a self-contained file.'); });
    let loaded: THREE.Object3D;
    if (['STEP','STP','IGES','IGS','BREP'].includes(ext)) loaded = await cadConvert(buffer, ext);
    else if (ext === 'GLB' || ext === 'GLTF') { const gltf = await new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer, ''); loaded = gltf.scene; }
    else if (ext === 'OBJ') loaded = new OBJLoader(manager).parse(new TextDecoder().decode(buffer));
    else if (ext === 'FBX') loaded = new FBXLoader(manager).parse(buffer, '');
    else if (ext === '3MF') loaded = new ThreeMFLoader(manager).parse(buffer);
    else { const geometry = ext === 'STL' ? new STLLoader().parse(buffer) : new PLYLoader().parse(buffer); geometry.computeVertexNormals(); loaded = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: '#a8b2ae', metalness: .6, roughness: .35, vertexColors: Boolean(geometry.attributes.color) })); loaded.name = group.name; }
    if (!['STEP','STP','IGES','IGS'].includes(ext)) loaded.scale.multiplyScalar(unit === 'm' ? 1000 : unit === 'in' ? 25.4 : 1);
    group.add(placeAssemblySource(loaded, input, sourceIndex));
    }
    const sourceCenter=centerAssembly(group).toArray();
    const info = inspectGroup(group);
    if (!info.parts || !info.triangles || !info.dimensions.every(Number.isFinite)) throw new Error('The file contains no viewable triangle geometry.');
    let i = 0; group.traverse(o => { if (o instanceof THREE.Mesh) { o.name ||= `Part ${++i}`; const p = new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3()); o.userData.explode = p.clone().normalize().multiplyScalar(Math.max(...info.dimensions) * .28).toArray(); } });
    worker.postMessage({ type: 'progress', progress: 65, stage: `Optimizing ${info.triangles.toLocaleString()} triangles` });
    const raw = await new GLTFExporter().parseAsync(group, { binary: true }) as ArrayBuffer;
    await MeshoptEncoder.ready; await MeshoptDecoder.ready;
    const io = new WebIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });
    const doc = await io.readBinary(new Uint8Array(raw));
    await doc.transform(dedup(), prune(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
    const bytes = await io.writeBinary(doc);
    worker.postMessage({ type: 'progress', progress: 90, stage: 'Preparing your preview' });
    worker.postMessage({ type: 'complete', glb: bytes.buffer, info, sourceCenter }, [bytes.buffer]);
  } catch (error) { worker.postMessage({ type: 'error', message: error instanceof Error ? error.message : 'Conversion failed. Try re-exporting this model as STEP or STL.' }); }
};