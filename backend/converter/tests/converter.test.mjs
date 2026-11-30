import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { crc32, inflateSync } from 'node:zlib';
import { NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { LIMITS, validateManifest, readInputs, readRegular, validateStep } from '../limits.mjs';
import { createAssembly, xyzQuaternion, rotate } from '../geometry.mjs';
import { renderThumbnail } from '../thumbnail.mjs';
import { makeStep } from '../fixtures/generate.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = await readFile(new URL('../fixtures/block.step', import.meta.url));
const source = (index = 0, overrides = {}) => ({ file: `source-${index}.step`, name: `Block-${index}.step`, format: 'STEP',
  size: fixture.length, unit: 'mm', translation: [0, 0, 0], rotation: [0, 0, 0], ...overrides });
const expectCode = code => error => error.code === code;
async function workspace(t, sources = [source()], contents = sources.map(() => fixture)) {
  const work = await mkdtemp(path.join(tmpdir(), 'cadmium-step-test-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  for (const [index, input] of sources.entries()) await writeFile(path.join(work, input.file), contents[index]);
  await writeFile(path.join(work, 'manifest.json'), JSON.stringify({ sources }));
  return work;
}
function convert(work) {
  return spawnSync(process.execPath, ['--max-old-space-size=512', '--wasm-max-mem-pages=16384', path.join(root, 'convert.mjs'),
    path.join(work, 'manifest.json'), work], { cwd: work, env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    input: '', encoding: 'utf8', timeout: 20000, maxBuffer: 16384 });
}
async function decode(work) {
  const glb = await readFile(path.join(work, 'model.glb'));
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions([EXTMeshoptCompression]).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const document = await io.readBinary(glb);
  const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'));
  const metadata = JSON.parse(await readFile(path.join(work, 'result.json'), 'utf8'));
  return { document, json, metadata, glb };
}
function worldBounds(document) {
  const bounds = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  for (const node of document.getRoot().listNodes()) {
    if (!node.getMesh()) continue;
    const matrix = node.getWorldMatrix();
    const positions = node.getMesh().listPrimitives()[0].getAttribute('POSITION').getArray();
    for (let index = 0; index < positions.length; index += 3) for (let axis = 0; axis < 3; axis++) {
      const value = matrix[axis] * positions[index] + matrix[4 + axis] * positions[index + 1]
        + matrix[8 + axis] * positions[index + 2] + matrix[12 + axis];
      bounds[0][axis] = Math.min(bounds[0][axis], value);
      bounds[1][axis] = Math.max(bounds[1][axis], value);
    }
  }
  return bounds;
}
function inspectPNG(png) {
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const tags = [], compressed = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset), tag = png.subarray(offset + 4, offset + 8), body = png.subarray(offset + 8, offset + 8 + length);
    assert.equal(png.readUInt32BE(offset + 8 + length), crc32(body, crc32(tag)));
    tags.push(tag.toString());
    if (tag.toString() === 'IHDR') {
      assert.equal(body.readUInt32BE(0), 384);
      assert.equal(body.readUInt32BE(4), 384);
      assert.deepEqual([...body.subarray(8)], [8, 6, 0, 0, 0]);
    }
    if (tag.toString() === 'IDAT') compressed.push(body);
    offset += length + 12;
  }
  assert.deepEqual(tags, ['IHDR', 'IDAT', 'IEND']);
  const rows = inflateSync(Buffer.concat(compressed), { maxOutputLength: 384 * (384 * 4 + 1) });
  let foreground = 0;
  const colors = new Set();
  for (let y = 0; y < 384; y++) {
    assert.equal(rows[y * 1537], 0);
    for (let x = 0; x < 384; x++) {
      const offset = y * 1537 + 1 + x * 4, color = rows.subarray(offset, offset + 3).toString('hex');
      assert.equal(rows[offset + 3], 255);
      colors.add(color);
      if (color !== '131614') foreground++;
    }
  }
  return { foreground, colors };
}
const meshResult = () => ({ success: true, root: { name: 'Named assembly', meshes: [0], children: [] }, meshes: [{ name: 'Triangle',
  attributes: { position: { array: [0, 0, 0, 10, 0, 0, 0, 20, 0] } }, index: { array: [0, 1, 2] } }] });

test('fixture is original reproducible six-plane STEP data', async () => {
  assert.equal(fixture.toString(), makeStep());
  assert.equal((fixture.toString().match(/FACE_SURFACE\(/g) ?? []).length, 6);
  validateStep(fixture);
});
test('real WASM conversion emits named, self-contained Meshopt geometry and a real PNG', async t => {
  const work = await workspace(t), result = convert(work);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, 'STAGE converting\nSTAGE thumbnail\n');
  const { document, json, metadata, glb } = await decode(work);
  assert.deepEqual(metadata, { tri_count: 12, part_count: 1, bbox: [10, 20, 30] });
  assert.deepEqual(json.extensionsRequired, ['EXT_meshopt_compression']);
  assert.ok(json.bufferViews.every(view => view.extensions.EXT_meshopt_compression.byteLength > 0));
  assert.ok(json.buffers.every(buffer => !Object.hasOwn(buffer, 'uri')));
  assert.equal(json.images, undefined);
  assert.equal(json.textures, undefined);
  assert.ok(glb.length <= LIMITS.glb);
  const nodes = document.getRoot().listNodes(), part = nodes.find(node => node.getMesh());
  assert.equal(part.getName(), 'Block-0.step / Calibration block');
  assert.equal(part.getParentNode().getName(), 'Calibration block');
  assert.equal(part.getParentNode().getParentNode().getName(), 'Assembly');
  assert.equal(part.getExtras().sourceIndex, 0);
  assert.deepEqual(nodes.find(node => node.getExtras().unit === 'mm').getExtras().sourceCenter, [5, 10, 15]);
  assert.deepEqual(worldBounds(document), [[-5, -10, -15], [5, 10, 15]]);
  const primitive = part.getMesh().listPrimitives()[0];
  assert.equal(primitive.getIndices().getCount(), 36);
  assert.ok([...primitive.getAttribute('NORMAL').getArray()].every(Number.isFinite));
  const png = await readFile(path.join(work, 'thumbnail.png')), pixels = inspectPNG(png);
  assert.ok(png.length <= LIMITS.png && pixels.foreground > 10000 && pixels.foreground < 384 * 384 * 0.8);
  assert.ok(pixels.colors.size >= 4);
  assert.deepEqual(await readFile(path.join(work, 'source-0.step')), fixture);
});
test('two STEP/STP sources retain hierarchy, source translation, XYZ rotation, and ONE shared center', async t => {
  const inputs = [source(), source(1, { file: 'source-1.stp', name: 'Placed.stp', format: 'STP', translation: [30, 0, 0], rotation: [0, 0, 90] })];
  const work = await workspace(t, inputs);
  assert.equal(convert(work).status, 0);
  const { document, metadata } = await decode(work);
  assert.equal(metadata.part_count, 2);
  assert.equal(metadata.tri_count, 24);
  metadata.bbox.forEach((value, axis) => assert.ok(Math.abs(value - [30, 20, 30][axis]) < 1e-8));
  const root = document.getRoot().getDefaultScene().listChildren()[0], placements = root.listChildren();
  assert.equal(root.getName(), 'Multi-file assembly');
  assert.deepEqual(placements.map(node => node.getName()), ['1. Block-0.step', '2. Placed.stp']);
  assert.deepEqual(placements[0].getTranslation(), [-15, -10, -15]);
  assert.deepEqual(placements[1].getTranslation(), [15, -10, -15]);
  const bounds = worldBounds(document);
  for (let axis = 0; axis < 3; axis++) assert.ok(Math.abs(bounds[0][axis] + bounds[1][axis]) < 1e-8);
});
test('all 32 real STEP sources convert within the same assembly contract', async t => {
  const inputs = Array.from({ length: 32 }, (_, index) => source(index, { translation: [15 * index, 0, 0] }));
  const work = await workspace(t, inputs);
  assert.equal(convert(work).status, 0);
  const { metadata } = await decode(work);
  assert.deepEqual(metadata, { tri_count: 384, part_count: 32, bbox: [475, 20, 30] });
});
test('recenter uses transformed local bounding-box corners, matching Three Box3 defaults', () => {
  const input = source(0, { translation: [123, 456, 0], rotation: [0, 0, 45] });
  const assembly = createAssembly([input]);
  assembly.addSource(meshResult(), input, 0);
  const { metadata, document } = assembly.finish();
  for (const value of metadata.bbox.slice(0, 2)) assert.ok(Math.abs(value - 30 / Math.sqrt(2)) < 1e-10);
  assert.equal(metadata.bbox[2], 0);
  const center = document.getRoot().getDefaultScene().listChildren()[0].getExtras().sourceCenter;
  assert.ok(Math.abs(center[0] - (123 - 5 / Math.sqrt(2))) < 1e-10);
  assert.ok(Math.abs(center[1] - (456 + 15 / Math.sqrt(2))) < 1e-10);
});
test('intrinsic XYZ degrees equal independent Rz then Ry then Rx point rotations', () => {
  const degrees = [25, -35, 70], radians = degrees.map(value => value * Math.PI / 180), point = [3, -2, 7];
  let [x, y, z] = point;
  [x, y] = [x * Math.cos(radians[2]) - y * Math.sin(radians[2]), x * Math.sin(radians[2]) + y * Math.cos(radians[2])];
  [x, z] = [x * Math.cos(radians[1]) + z * Math.sin(radians[1]), -x * Math.sin(radians[1]) + z * Math.cos(radians[1])];
  [y, z] = [y * Math.cos(radians[0]) - z * Math.sin(radians[0]), y * Math.sin(radians[0]) + z * Math.cos(radians[0])];
  rotate(point, xyzQuaternion(degrees)).forEach((value, axis) => assert.ok(Math.abs(value - [x, y, z][axis]) < 1e-12));
});
test('STEP embedded metre units become mm; thumbnails respond to actual geometry', async t => {
  const metre = Buffer.from(makeStep([0.03, 0.02, 0.01], false));
  const work = await workspace(t, [source(0, { size: metre.length })], [metre]);
  assert.equal(convert(work).status, 0);
  const { metadata } = await decode(work);
  metadata.bbox.forEach((value, axis) => assert.ok(Math.abs(value - [30, 20, 10][axis]) < 1e-5));
  const ordinary = await workspace(t);
  assert.equal(convert(ordinary).status, 0);
  const a = await readFile(path.join(work, 'thumbnail.png')), b = await readFile(path.join(ordinary, 'thumbnail.png'));
  assert.notDeepEqual(a, b);
  assert.ok(inspectPNG(a).foreground > 1000);
});
for (const filename of ['../source-0.step', '/etc/passwd', 'https://example.test/model.step', 'file:///secret', 'source-0.step/extra', 'source-0.step\0', 'source-0%2estep', 'source-1.step']) {
  test(`manifest rejects untrusted filename ${JSON.stringify(filename)}`, () => {
    assert.throws(() => validateManifest({ sources: [source(0, { file: filename })] }), expectCode('invalid_file'));
  });
}
for (const override of [{ url: 'https://example.test/token' }, { translation: [NaN, 0, 0] }, { rotation: [Infinity, 0, 0] },
  { translation: [1e6 + 1, 0, 0] }, { rotation: [36001, 0, 0] }, { unit: 'in' }, { format: 'STL' }, { name: 'https:x.step' },
  { size: -1 }, { size: true }, { size: LIMITS.input + 1 }]) {
  test(`manifest rejects unsupported field/value ${JSON.stringify(override)}`, () => {
    assert.throws(() => validateManifest({ sources: [source(0, override)] }), expectCode('invalid_file'));
  });
}
test('manifest count, aggregate input, and unknown top-level fields are bounded', () => {
  assert.equal(validateManifest({ sources: Array.from({ length: 32 }, (_, index) => source(index)) }).length, 32);
  for (const sources of [[], Array.from({ length: 33 }, (_, index) => source(index))]) assert.throws(() => validateManifest({ sources }), expectCode('invalid_file'));
  assert.throws(() => validateManifest({ sources: [source(0, { size: LIMITS.input }), source(1)] }), expectCode('resource_limit'));
  assert.throws(() => validateManifest({ sources: [source()], url: 'https://example.test/' }), expectCode('invalid_file'));
});
test('symlinks, hardlinks, stale outputs, and file size mismatches fail closed', async t => {
  const work = await workspace(t), sourcePath = path.join(work, 'source-0.step');
  await rm(sourcePath);
  await symlink(path.join(root, 'fixtures/block.step'), sourcePath);
  await assert.rejects(readRegular(sourcePath, LIMITS.input));
  await rm(sourcePath);
  await writeFile(sourcePath, fixture);
  await link(sourcePath, path.join(work, 'alias'));
  await assert.rejects(readRegular(sourcePath, LIMITS.input), expectCode('invalid_file'));
  await rm(path.join(work, 'alias'));
  await assert.rejects(readRegular(sourcePath, LIMITS.input, fixture.length + 1), expectCode('invalid_file'));
  await writeFile(path.join(work, 'model.glb'), 'stale');
  await assert.rejects(readInputs(path.join(work, 'manifest.json'), work), expectCode('invalid_file'));
});
test('CLI rejects URL extras without echoing names or secret text', async t => {
  const work = await workspace(t);
  await writeFile(path.join(work, 'manifest.json'), JSON.stringify({ sources: [source(0, { url: 'https://example.test/private-token' })] }));
  const result = convert(work);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'ERROR invalid_file\n');
  assert.equal(result.stderr, '');
});
test('non-STEP bytes do not reach tessellation', async t => {
  const work = await workspace(t, [source(0, { size: 11 })], [Buffer.from('not a model')]);
  const result = convert(work);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'STAGE converting\nERROR invalid_file\n');
  assert.equal(result.stderr, '');
});
test('geometry rejects nonfinite coordinates, invalid indices and empty solids', () => {
  for (const mutate of [result => { result.meshes[0].attributes.position.array[0] = NaN; },
    result => { result.meshes[0].index.array[2] = 99; }, result => { result.meshes = []; },
    result => { result.meshes[0].attributes.normal = { array: [Infinity] }; }]) {
    const result = meshResult(); mutate(result);
    assert.throws(() => createAssembly([source()]).addSource(result, source(), 0), expectCode('invalid_file'));
  }
});
test('triangle, part, hierarchy depth, and raster budgets reject rather than silently simplify', () => {
  const tooManyTriangles = meshResult();
  tooManyTriangles.meshes[0].index.array = new Array((LIMITS.triangles + 1) * 3);
  assert.throws(() => createAssembly([source()]).addSource(tooManyTriangles, source(), 0), expectCode('resource_limit'));
  const tooManyParts = meshResult(); tooManyParts.root.meshes = new Array(LIMITS.parts + 1).fill(0);
  assert.throws(() => createAssembly([source()]).addSource(tooManyParts, source(), 0), expectCode('resource_limit'));
  const tooDeep = meshResult();
  for (let depth = 0; depth <= LIMITS.depth; depth++) tooDeep.root = { children: [tooDeep.root] };
  assert.throws(() => createAssembly([source()]).addSource(tooDeep, source(), 0), expectCode('resource_limit'));
  const assembly = createAssembly([source()]); assembly.addSource(meshResult(), source(), 0);
  const { parts, metadata } = assembly.finish();
  assert.throws(() => renderThumbnail(parts, metadata.bbox, 1), expectCode('resource_limit'));
});
