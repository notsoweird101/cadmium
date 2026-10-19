import { mkdir, writeFile } from 'node:fs/promises';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { WebIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, prune, meshopt } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';
import { buildSample, inspectGroup } from '../src/lib/geometry';
import { samples } from '../src/lib/catalog';

// GLTFExporter uses FileReader for its in-memory Blob. No external CAD application.
class NodeFileReader {
  result: ArrayBuffer | string | null = null;
  onloadend: (() => void) | null = null;
  async readAsArrayBuffer(blob: Blob) { this.result = await blob.arrayBuffer(); this.onloadend?.(); }
  async readAsDataURL(blob: Blob) { this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`; this.onloadend?.(); }
}
Object.assign(globalThis, { FileReader: NodeFileReader });
async function main() {
  await mkdir('public/models', { recursive: true });
  await MeshoptEncoder.ready;
  const io = new WebIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
  const manifest = [];
  for (const sample of samples) {
    const model = buildSample(sample.kind!);
    const binary = await new GLTFExporter().parseAsync(model, { binary: true }) as ArrayBuffer;
    const doc = await io.readBinary(new Uint8Array(binary));
    await doc.transform(dedup(), prune(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
    const glb = await io.writeBinary(doc);
    await writeFile(`public/models/${sample.id}.glb`, glb);
    const info = inspectGroup(model);
    manifest.push({ ...sample, ...info, file_size: glb.byteLength, original_format: 'GLB', license: 'CC0-1.0', author: 'CADmium', glb_path: `/models/${sample.id}.glb` });
    console.log(sample.id, info, `${glb.byteLength} bytes`);
  }
  await writeFile('public/models/manifest.json', JSON.stringify(manifest, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });