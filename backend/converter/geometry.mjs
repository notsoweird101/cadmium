import { Document, Logger } from '@gltf-transform/core';
import { LIMITS, requireThat, safeName } from './limits.mjs';

export function xyzQuaternion(degrees) {
  const [x, y, z] = degrees.map(value => value * Math.PI / 360);
  const [a, b, c] = [Math.cos(x), Math.cos(y), Math.cos(z)];
  const [d, e, f] = [Math.sin(x), Math.sin(y), Math.sin(z)];
  return [d * b * c + a * e * f, a * e * c - d * b * f,
    a * b * f + d * e * c, a * b * c - d * e * f];
}
export function rotate(point, q) {
  const [x, y, z] = point;
  const tx = 2 * (q[1] * z - q[2] * y), ty = 2 * (q[2] * x - q[0] * z), tz = 2 * (q[0] * y - q[1] * x);
  return [x + q[3] * tx + q[1] * tz - q[2] * ty,
    y + q[3] * ty + q[2] * tx - q[0] * tz, z + q[3] * tz + q[0] * ty - q[1] * tx];
}
export function corners(bounds) {
  return Array.from({ length: 8 }, (_, index) => [0, 1, 2].map(axis => bounds[(index >> axis) & 1][axis]));
}
function expand(bounds, point) {
  for (let axis = 0; axis < 3; axis++) {
    requireThat(Number.isFinite(point[axis]) && Math.abs(point[axis]) <= LIMITS.coordinate);
    bounds[0][axis] = Math.min(bounds[0][axis], point[axis]);
    bounds[1][axis] = Math.max(bounds[1][axis], point[axis]);
  }
}
const emptyBounds = () => [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
const linear = value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
const DEFAULT_COLOR = [163, 176, 177].map(value => linear(value / 255));
function normalsFor(positions, indices) {
  const normals = new Float32Array(positions.length);
  for (let offset = 0; offset < indices.length; offset += 3) {
    const [a, b, c] = [indices[offset] * 3, indices[offset + 1] * 3, indices[offset + 2] * 3];
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    for (const vertex of [a, b, c]) {
      normals[vertex] += uy * vz - uz * vy;
      normals[vertex + 1] += uz * vx - ux * vz;
      normals[vertex + 2] += ux * vy - uy * vx;
    }
  }
  for (let offset = 0; offset < normals.length; offset += 3) {
    const length = Math.hypot(normals[offset], normals[offset + 1], normals[offset + 2]);
    if (length > 0) for (let axis = 0; axis < 3; axis++) normals[offset + axis] /= length;
  }
  return normals;
}
function validateMesh(mesh, counts) {
  const positions = mesh?.attributes?.position?.array, indices = mesh?.index?.array;
  requireThat(Array.isArray(positions) && positions.length >= 9 && positions.length % 3 === 0);
  requireThat(Array.isArray(indices) && indices.length >= 3 && indices.length % 3 === 0);
  counts.vertices += positions.length / 3;
  counts.uniqueTriangles += indices.length / 3;
  requireThat(counts.vertices <= LIMITS.vertices && counts.uniqueTriangles <= LIMITS.triangles, 'resource_limit');
  requireThat(positions.every(value => Number.isFinite(value) && Math.abs(value) <= LIMITS.coordinate));
  requireThat(indices.every(value => Number.isSafeInteger(value) && value >= 0 && value < positions.length / 3));
  const position = new Float32Array(positions), index = new Uint32Array(indices), bounds = emptyBounds();
  for (let offset = 0; offset < position.length; offset += 3) expand(bounds, position.subarray(offset, offset + 3));
  const inputNormals = mesh.attributes.normal?.array;
  if (inputNormals !== undefined) requireThat(Array.isArray(inputNormals) && inputNormals.length === positions.length
    && inputNormals.every(value => Number.isFinite(value) && Math.abs(value) <= 1.001));
  const normal = inputNormals ? new Float32Array(inputNormals) : normalsFor(position, index);
  const color = mesh.color ?? DEFAULT_COLOR;
  requireThat(Array.isArray(color) && color.length === 3 && color.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
  return { position, index, normal, color, bounds };
}
export function createAssembly(sources) {
  const document = new Document().setLogger(new Logger(Logger.Verbosity.SILENT));
  const buffer = document.createBuffer();
  const assembly = document.createNode(sources.length > 1 ? 'Multi-file assembly' : sources[0].name.replace(/\.[^.]+$/, ''));
  const scene = document.createScene('CADmium');
  document.getRoot().setDefaultScene(scene);
  scene.addChild(assembly);
  const bounds = emptyBounds(), parts = [], placements = [];
  const counts = { vertices: 0, instanceVertices: 0, uniqueParts: 0, uniqueTriangles: 0, triangles: 0, parts: 0, groups: 0 };
  const accessor = (type, values) => document.createAccessor().setType(type).setArray(values).setBuffer(buffer);
  function addSource(result, source, sourceIndex) {
    requireThat(result?.success && Array.isArray(result.meshes) && result.meshes.length > 0);
    counts.uniqueParts += result.meshes.length;
    requireThat(counts.uniqueParts <= LIMITS.parts, 'resource_limit');
    const rotation = xyzQuaternion(source.rotation);
    const placement = document.createNode(`${sourceIndex + 1}. ${source.name}`).setRotation(rotation)
      .setTranslation(source.translation).setExtras({ sourceIndex });
    assembly.addChild(placement);
    placements.push(placement);
    const geometry = result.meshes.map(mesh => validateMesh(mesh, counts));
    const gltfMeshes = geometry.map((mesh, index) => {
      const material = document.createMaterial().setBaseColorFactor([...mesh.color, 1]).setMetallicFactor(0.65)
        .setRoughnessFactor(0.35).setDoubleSided(true);
      const primitive = document.createPrimitive().setAttribute('POSITION', accessor('VEC3', mesh.position))
        .setAttribute('NORMAL', accessor('VEC3', mesh.normal)).setIndices(accessor('SCALAR', mesh.index)).setMaterial(material);
      return document.createMesh(safeName(result.meshes[index].name, `CAD part ${index + 1}`)).addPrimitive(primitive);
    });
    const referenced = new Set(), visited = new Set();
    const stack = [{ input: result.root, parent: placement, depth: 0 }];
    while (stack.length) {
      const { input, parent, depth } = stack.pop();
      requireThat(input && typeof input === 'object' && !visited.has(input));
      requireThat(++counts.groups <= LIMITS.groups && depth <= LIMITS.depth, 'resource_limit');
      visited.add(input);
      const group = document.createNode(safeName(input.name, 'Assembly'));
      parent.addChild(group);
      const references = input.meshes ?? [], children = input.children ?? [];
      requireThat(Array.isArray(references) && Array.isArray(children));
      requireThat(children.length <= LIMITS.groups && references.length <= LIMITS.parts, 'resource_limit');
      for (const index of references) {
        requireThat(Number.isSafeInteger(index) && index >= 0 && index < geometry.length);
        const mesh = geometry[index];
        counts.parts++;
        counts.triangles += mesh.index.length / 3;
        counts.instanceVertices += mesh.position.length / 3;
        requireThat(counts.instanceVertices <= LIMITS.vertices, 'resource_limit');
        requireThat(counts.parts <= LIMITS.parts && counts.triangles <= LIMITS.triangles, 'resource_limit');
        const node = document.createNode(`${source.name} / ${gltfMeshes[index].getName()}`)
          .setMesh(gltfMeshes[index]).setExtras({ sourceIndex });
        group.addChild(node);
        const worldBounds = emptyBounds();
        for (const point of corners(mesh.bounds)) {
          const world = rotate(point, rotation).map((value, axis) => value + source.translation[axis]);
          expand(bounds, world);
          expand(worldBounds, world);
        }
        parts.push({ ...mesh, rotation, translation: source.translation, worldBounds, node });
        referenced.add(index);
      }
      for (let index = children.length - 1; index >= 0; index--) stack.push({ input: children[index], parent: group, depth: depth + 1 });
      requireThat(stack.length <= LIMITS.groups, 'resource_limit');
    }
    requireThat(referenced.size === geometry.length);
  }
  function finish() {
    const bbox = bounds[1].map((value, axis) => value - bounds[0][axis]);
    requireThat(counts.parts > 0 && counts.triangles > 0 && bbox.every(Number.isFinite) && bbox.some(value => value > 0));
    const center = bounds[0].map((value, axis) => (value + bounds[1][axis]) / 2);
    for (const placement of placements) placement.setTranslation(placement.getTranslation().map((value, axis) => value - center[axis]));
    for (const part of parts) {
      part.translation = part.translation.map((value, axis) => value - center[axis]);
      const partCenter = part.worldBounds[0].map((value, axis) => (value + part.worldBounds[1][axis]) / 2 - center[axis]);
      const length = Math.hypot(...partCenter);
      part.node.setExtras({ ...part.node.getExtras(), explode: partCenter.map(value => length ? value / length * Math.max(...bbox) * 0.28 : 0) });
    }
    assembly.setExtras({ unit: 'mm', sourceCenter: center });
    return { document, parts, metadata: { tri_count: counts.triangles, part_count: counts.parts, bbox } };
  }
  return { addSource, finish };
}
