import { crc32, deflateSync } from 'node:zlib';
import { LIMITS, requireThat } from './limits.mjs';
import { rotate, corners } from './geometry.mjs';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = value => { const length = Math.hypot(...value); return value.map(number => number / length); };
const forward = normalize([1.6, 1.2, 2]);
const right = normalize(cross([0, 1, 0], forward));
const up = cross(forward, right);
const light = normalize([-0.3, 0.6, 1]);
const srgb = value => value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
const edge = (a, b, x, y) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
function chunk(type, data) {
  const tag = Buffer.from(type, 'ascii'), length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(data, crc32(tag)));
  return Buffer.concat([length, tag, data, checksum]);
}
export function encodePNG(pixels, size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let row = 0; row < size; row++) pixels.copy(rows, row * (size * 4 + 1) + 1, row * size * 4, (row + 1) * size * 4);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
export function renderThumbnail(parts, bbox, pixelBudget = LIMITS.raster) {
  requireThat(Number.isSafeInteger(pixelBudget) && pixelBudget > 0 && pixelBudget <= LIMITS.raster, 'resource_limit');
  const size = LIMITS.thumbnail, pixels = Buffer.alloc(size * size * 4), depth = new Float64Array(size * size).fill(-Infinity);
  for (let index = 0; index < pixels.length; index += 4) pixels.set([19, 22, 20, 255], index);
  const projectedBounds = corners([bbox.map(value => -value / 2), bbox.map(value => value / 2)])
    .map(point => [dot(point, right), dot(point, up)]);
  const width = Math.max(...projectedBounds.map(point => Math.abs(point[0]))) * 2;
  const height = Math.max(...projectedBounds.map(point => Math.abs(point[1]))) * 2;
  const scale = size * 0.82 / Math.max(width, height);
  requireThat(Number.isFinite(scale) && scale > 0);
  let tested = 0, drawn = 0;
  for (const part of parts) {
    const projected = new Float64Array(part.position.length);
    for (let offset = 0; offset < part.position.length; offset += 3) {
      const world = rotate(part.position.subarray(offset, offset + 3), part.rotation)
        .map((value, axis) => value + part.translation[axis]);
      projected.set([dot(world, right), dot(world, up), dot(world, forward)], offset);
    }
    for (let offset = 0; offset < part.index.length; offset += 3) {
      const points = [0, 1, 2].map(index => projected.subarray(part.index[offset + index] * 3, part.index[offset + index] * 3 + 3));
      const screen = points.map(point => [point[0] * scale + size / 2, -point[1] * scale + size / 2, point[2]]);
      const [a, b, c] = screen, area = edge(a, b, c[0], c[1]);
      if (Math.abs(area) < 1e-10) continue;
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      tested += Math.max(0, x1 - x0 + 1) * Math.max(0, y1 - y0 + 1);
      requireThat(tested <= pixelBudget, 'resource_limit');
      const normal = cross(points[1].map((value, axis) => value - points[0][axis]), points[2].map((value, axis) => value - points[0][axis]));
      const brightness = 0.28 + 0.72 * Math.abs(dot(normal, light)) / (Math.hypot(...normal) || 1);
      const color = part.color.map(value => Math.round(255 * srgb(Math.min(1, value * brightness))));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const u = edge(b, c, x + 0.5, y + 0.5) / area, v = edge(c, a, x + 0.5, y + 0.5) / area, w = 1 - u - v;
        if (u < -1e-9 || v < -1e-9 || w < -1e-9) continue;
        const z = u * a[2] + v * b[2] + w * c[2], pixel = y * size + x;
        if (z <= depth[pixel]) continue;
        depth[pixel] = z;
        pixels.set(color, pixel * 4);
        drawn++;
      }
    }
  }
  requireThat(drawn > 0);
  const png = encodePNG(pixels, size);
  requireThat(png.length <= LIMITS.png, 'resource_limit');
  return png;
}
