import { constants } from 'node:fs';
import { open, lstat, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';

export const LIMITS = Object.freeze({
  sources: 32, input: 100 * 1024 ** 2, glb: 100 * 1024 ** 2, png: 2 * 1024 ** 2,
  manifest: 64 * 1024, result: 4096, glbJson: 8 * 1024 ** 2, triangles: 1_000_000, parts: 10_000,
  vertices: 3_000_000, groups: 20_000, depth: 64, coordinate: 1e9,
  thumbnail: 384, raster: 25_000_000,
});
export const CODES = new Set(['invalid_file', 'conversion_failed', 'resource_limit', 'dependency_unavailable']);
export class ConversionError extends Error {
  constructor(code) { super(CODES.has(code) ? code : 'conversion_failed'); this.code = this.message; }
}
export function requireThat(condition, code = 'invalid_file') {
  if (!condition) throw new ConversionError(code);
}
export function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
export function vector(value, limit) {
  return Array.isArray(value) && value.length === 3
    && value.every(number => typeof number === 'number' && Number.isFinite(number) && Math.abs(number) <= limit);
}
export function validateManifest(value) {
  requireThat(exactKeys(value, ['sources']));
  requireThat(Array.isArray(value.sources) && value.sources.length >= 1 && value.sources.length <= LIMITS.sources);
  let total = 0;
  for (const [index, source] of value.sources.entries()) {
    requireThat(exactKeys(source, ['file', 'name', 'format', 'size', 'unit', 'translation', 'rotation']));
    requireThat(source.file === `source-${index}.step` || source.file === `source-${index}.stp`);
    requireThat(typeof source.name === 'string' && source.name.length <= 180
      && !/[\x00-\x1f\x7f/\\:]/.test(source.name) && /\.(step|stp)$/i.test(source.name));
    requireThat(['STEP', 'STP'].includes(source.format) && source.unit === 'mm');
    requireThat(Number.isSafeInteger(source.size) && source.size > 0 && source.size <= LIMITS.input);
    requireThat(vector(source.translation, 1e6) && vector(source.rotation, 36000));
    total += source.size;
  }
  requireThat(total <= LIMITS.input, 'resource_limit');
  return value.sources;
}
export async function readRegular(filename, maximum, expectedSize) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    requireThat(info.isFile() && info.nlink === 1 && info.size > 0);
    requireThat(info.size <= maximum, 'resource_limit');
    requireThat(expectedSize === undefined || info.size === expectedSize);
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      requireThat(bytesRead > 0);
      offset += bytesRead;
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, offset);
    requireThat(extra.bytesRead === 0 && (await handle.stat()).size === info.size);
    return bytes;
  } finally { await handle.close(); }
}
export async function readInputs(manifestPath, workdir) {
  requireThat(path.isAbsolute(workdir) && path.isAbsolute(manifestPath));
  requireThat(!(await lstat(workdir)).isSymbolicLink());
  const root = await realpath(workdir);
  requireThat(path.resolve(manifestPath) === path.join(path.resolve(workdir), 'manifest.json'));
  const sources = validateManifest(JSON.parse((await readRegular(path.join(root, 'manifest.json'), LIMITS.manifest)).toString('utf8')));
  const allowed = new Set(['manifest.json', ...sources.map(source => source.file)]);
  const entries = await readdir(root);
  requireThat(entries.length === allowed.size && entries.every(entry => allowed.has(entry)));
  return { root, sources };
}
export function validateStep(bytes) {
  const head = bytes.subarray(0, 65536).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  const tail = bytes.subarray(Math.max(0, bytes.length - 4096)).toString('utf8').trimEnd();
  requireThat(head.startsWith('ISO-10303-21;') && head.includes('FILE_SCHEMA') && tail.endsWith('END-ISO-10303-21;'));
}
export function safeName(value, fallback) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 180) || fallback : fallback;
}
export async function writeExclusive(root, filename, bytes, maximum) {
  requireThat(bytes.byteLength > 0 && bytes.byteLength <= maximum, 'resource_limit');
  const handle = await open(path.join(root, filename), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); } finally { await handle.close(); }
}
