import path from 'node:path';
import { LIMITS, ConversionError, requireThat, readInputs, readRegular, validateStep, writeExclusive } from './limits.mjs';

const stage = name => process.stdout.write(`STAGE ${name}\n`);
for (const name of ['log', 'info', 'debug', 'warn', 'error']) console[name] = () => {};
async function main() {
  requireThat(process.versions.node.split('.')[0] === '24', 'dependency_unavailable');
  requireThat(process.argv.length === 4);
  const { root, sources } = await readInputs(process.argv[2], process.argv[3]);
  stage('converting');
  let NodeIO, EXTMeshoptCompression, MeshoptEncoder, occt, createAssembly, renderThumbnail;
  try {
    ({ NodeIO } = await import('@gltf-transform/core'));
    ({ EXTMeshoptCompression } = await import('@gltf-transform/extensions'));
    ({ MeshoptEncoder } = await import('meshoptimizer'));
    ({ createAssembly } = await import('./geometry.mjs'));
    ({ renderThumbnail } = await import('./thumbnail.mjs'));
    const { default: factory } = await import('occt-import-js');
    occt = await factory({ print: () => {}, printErr: () => {} });
    await MeshoptEncoder.ready;
  } catch { throw new ConversionError('dependency_unavailable'); }
  const assembly = createAssembly(sources);
  for (const [index, source] of sources.entries()) {
    const bytes = await readRegular(path.join(root, source.file), LIMITS.input, source.size);
    validateStep(bytes);
    const result = occt.ReadStepFile(bytes, { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio',
      linearDeflection: 0.001, angularDeflection: 0.35 });
    assembly.addSource(result, source, index);
  }
  const { document, parts, metadata } = assembly.finish();
  document.createExtension(EXTMeshoptCompression).setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  const io = new NodeIO().registerExtensions([EXTMeshoptCompression]).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
  const glb = await io.writeBinary(document);
  requireThat(glb.length <= LIMITS.glb, 'resource_limit');
  requireThat(new DataView(glb.buffer, glb.byteOffset, glb.byteLength).getUint32(12, true) <= LIMITS.glbJson, 'resource_limit');
  stage('thumbnail');
  const png = renderThumbnail(parts, metadata.bbox);
  await writeExclusive(root, 'model.glb', glb, LIMITS.glb);
  await writeExclusive(root, 'thumbnail.png', png, LIMITS.png);
  await writeExclusive(root, 'result.json', Buffer.from(JSON.stringify(metadata) + '\n'), LIMITS.result);
}
try { await main(); } catch (error) {
  const resource = error instanceof RangeError || /out of memory|memory access out of bounds|cannot enlarge memory/i.test(error?.message ?? '');
  const fileError = ['ELOOP', 'ENOENT', 'EISDIR', 'EEXIST', 'ENOTDIR'].includes(error?.code) || error instanceof SyntaxError;
  const code = error instanceof ConversionError ? error.code : resource ? 'resource_limit' : fileError ? 'invalid_file' : 'conversion_failed';
  process.stdout.write(`ERROR ${code}\n`);
  process.exitCode = 1;
}
