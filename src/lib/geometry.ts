import * as THREE from 'three';
import type { SampleKind } from './catalog';

export interface GearParameters { teeth: number; module: number; pressureAngle: number; thickness: number; bore: number }
const TAU = Math.PI * 2;
const point = (radius: number, angle: number) => new THREE.Vector2(radius * Math.cos(angle), radius * Math.sin(angle));
const involute = (radius: number, base: number) => { const a = Math.acos(Math.min(1, base / radius)); return Math.tan(a) - a; };

// Analytic involute flank sampled at eight radii. mm; transverse 20 degree defaults.
// Root transition is a short radial connection, not a generated cutter trochoid.
export function gearOutline({ teeth, module, pressureAngle }: Pick<GearParameters, 'teeth' | 'module' | 'pressureAngle'>) {
  const pitch = teeth * module / 2;
  const base = pitch * Math.cos(pressureAngle * Math.PI / 180);
  const root = pitch - 1.25 * module, tip = pitch + module;
  const half = Math.PI / (2 * teeth), invPitch = involute(pitch, base);
  const points: THREE.Vector2[] = [];
  for (let tooth = 0; tooth < teeth; tooth++) {
    const center = tooth * TAU / teeth;
    points.push(point(root, center - Math.PI / teeth));
    points.push(point(root, center - half - invPitch));
    for (let i = 0; i <= 8; i++) {
      const r = Math.max(root, base) + (tip - Math.max(root, base)) * i / 8;
      points.push(point(r, center - half - invPitch + involute(r, base)));
    }
    for (let i = 8; i >= 0; i--) {
      const r = Math.max(root, base) + (tip - Math.max(root, base)) * i / 8;
      points.push(point(r, center + half + invPitch - involute(r, base)));
    }
    points.push(point(root, center + half + invPitch));
    // The next tooth owns this valley vertex; duplicates produce bevel spikes.
  }
  return points;
}
function hole(shape: THREE.Shape, x: number, y: number, radius: number) {
  const path = new THREE.Path(); path.absarc(x, y, radius, 0, TAU, true); shape.holes.push(path);
}
function extrude(shape: THREE.Shape, depth: number, bevel = .45) {
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: depth - 2 * bevel, steps: 1, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, curveSegments: 48 });
  geometry.translate(0, 0, -depth / 2 + bevel); geometry.computeVertexNormals(); return geometry;
}
export function gearGeometry(params: GearParameters) {
  const shape = new THREE.Shape(gearOutline(params));
  if (params.bore > 0) hole(shape, 0, 0, params.bore / 2);
  return extrude(shape, params.thickness, Math.min(.4, params.module * .18));
}
function ringGeometry(outer: number, inner: number, depth: number, holes = 0, holeOrbit = outer - 7) {
  const shape = new THREE.Shape(); shape.absarc(0, 0, outer, 0, TAU, false);
  if (inner > 0) hole(shape, 0, 0, inner);
  for (let i = 0; i < holes; i++) hole(shape, holeOrbit * Math.cos(i * TAU / holes), holeOrbit * Math.sin(i * TAU / holes), 3.2);
  return extrude(shape, depth);
}
function internalRing() {
  const shape = new THREE.Shape(); shape.absarc(0, 0, 72, 0, TAU, false);
  // Internal tooth-space visualization uses involute flanks; not a hobbing specification.
  const inner = new THREE.Path(gearOutline({ teeth: 60, module: 2, pressureAngle: 20 }).reverse());
  shape.holes.push(inner);
  for (let i = 0; i < 6; i++) hole(shape, 67 * Math.cos(i * TAU / 6), 67 * Math.sin(i * TAU / 6), 2.2);
  return extrude(shape, 22, .25);
}
const colors = { steel: '#87999f', alloy: '#c4c8c5', brass: '#b88a53', dark: '#39474b', silver: '#aebcc6' };
function material(color: string, roughness = .28) { return new THREE.MeshStandardMaterial({ color, metalness: .88, roughness }); }
function part(group: THREE.Group, name: string, geometry: THREE.BufferGeometry, color: string, position: [number, number, number] = [0, 0, 0], ratio = 0, axis = 'z') {
  const mesh = new THREE.Mesh(geometry, material(color)); mesh.name = name; mesh.position.set(...position);
  mesh.userData = { displayName: name, basePosition: position, gearRatio: ratio, axis, originalColor: color };
  mesh.castShadow = true; mesh.receiveShadow = true; group.add(mesh); return mesh;
}
function shaft(group: THREE.Group, name: string, radius: number, depth: number, position: [number, number, number]) {
  return part(group, name, ringGeometry(radius, 0, depth), colors.dark, position);
}
function addSpur(group: THREE.Group, teeth: number, x: number, name: string, ratio: number, color = colors.steel, thickness = 18, bore = 14) {
  return part(group, name, gearGeometry({ teeth, module: 2, pressureAngle: 20, thickness, bore }), color, [x, 0, 0], ratio);
}
export function buildSample(kind: SampleKind) {
  const group = new THREE.Group(); group.name = `CADmium ${kind}`;
  if (kind === 'planetary') {
    part(group, 'Annulus · 60 teeth', internalRing(), colors.steel);
    addSpur(group, 24, 0, 'Sun gear · 24 teeth', 1, colors.brass, 20, 16);
    for (let i = 0; i < 3; i++) {
      const a = i * TAU / 3;
      const planet = addSpur(group, 18, 0, `Planet ${i + 1} · 18 teeth`, -2 / 3, colors.alloy, 20, 10);
      planet.userData.orbitRatio = 2 / 7;
      planet.position.set(42 * Math.cos(a), 42 * Math.sin(a), 0); planet.rotation.z = a + Math.PI / 18;
    }
    part(group, 'Rear housing plate', ringGeometry(74, 8.5, 8, 6, 66), colors.dark, [0, 0, -21]);
    const carrier = new THREE.Shape(); carrier.absarc(0, 0, 51, 0, TAU, false); hole(carrier, 0, 0, 9);
    for (let i = 0; i < 3; i++) { const a = i * TAU / 3; hole(carrier, 42 * Math.cos(a), 42 * Math.sin(a), 5.4); const b = a + Math.PI / 3; hole(carrier, 26 * Math.cos(b), 26 * Math.sin(b), 12); }
    part(group, 'Planet carrier', extrude(carrier, 7), colors.brass, [0, 0, 22], 2 / 7);
    part(group, 'Input hub', ringGeometry(14, 8, 22), colors.silver, [0, 0, 32], 1);
    part(group, 'Retaining ring', ringGeometry(72, 60, 4, 6, 66), colors.alloy, [0, 0, 16]);
    part(group, 'Output hub', ringGeometry(16, 8.5, 17), colors.steel, [0, 0, -33], 2 / 7);
  } else if (kind === 'spur') {
    addSpur(group, 20, -40, 'Pinion · 20 teeth', 1, colors.brass);
    const driven = addSpur(group, 40, 20, 'Driven gear · 40 teeth', -.5); driven.rotation.z = Math.PI / 40;
    shaft(group, 'Input shaft', 6.8, 40, [-40, 0, 0]); shaft(group, 'Output shaft', 6.8, 40, [20, 0, 0]);
  } else if (kind === 'bearing') {
    part(group, 'Outer race', ringGeometry(50, 39, 26), colors.silver);
    part(group, 'Inner race', ringGeometry(27, 17, 26), colors.silver);
    for (let i = 0; i < 8; i++) { const a = i * TAU / 8; part(group, `Rolling element ${i + 1}`, new THREE.SphereGeometry(6.1, 24, 16), colors.alloy, [33 * Math.cos(a), 33 * Math.sin(a), 0]); }
    part(group, 'Front cage', ringGeometry(37, 29, 2), colors.brass, [0, 0, 6]);
    part(group, 'Rear cage', ringGeometry(37, 29, 2), colors.brass, [0, 0, -6]);
  } else if (kind === 'bevel') {
    const geo = gearGeometry({ teeth: 32, module: 2, pressureAngle: 20, thickness: 20, bore: 14 });
    const pos = geo.attributes.position; for (let i = 0; i < pos.count; i++) { const scale = .75 + (pos.getZ(i) + 10) / 80; pos.setXY(i, pos.getX(i) * scale, pos.getY(i) * scale); } geo.computeVertexNormals();
    part(group, 'Bevel crown · 32 teeth', geo, colors.brass, [0, 0, 0], 1);
    const pinion = part(group, 'Bevel pinion · 16 teeth', gearGeometry({ teeth: 16, module: 2, pressureAngle: 20, thickness: 18, bore: 10 }), colors.steel, [30, 0, 17], -2, 'x'); pinion.rotation.y = Math.PI / 2;
    shaft(group, 'Crown shaft', 6.8, 48, [0, 0, -16]); const s = shaft(group, 'Pinion shaft', 4.8, 36, [40, 0, 17]); s.rotation.y = Math.PI / 2;
  } else if (kind === 'worm') {
    addSpur(group, 40, 0, 'Worm wheel · 40 teeth', -1 / 40, colors.brass, 22);
    const points = Array.from({ length: 321 }, (_, i) => { const t = i / 320; const a = t * TAU * 5; return new THREE.Vector3(-43 + 86 * t, 10 * Math.cos(a), 10 * Math.sin(a)); });
    const worm = part(group, 'Single-start worm', new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 320, 2.4, 8, false), colors.silver, [0, 49, 0], 1, 'x');
    const core = shaft(group, 'Worm shaft', 7.4, 104, [0, 49, 0]); core.rotation.y = Math.PI / 2; core.userData.gearRatio = 1; core.userData.axis = 'x';
    shaft(group, 'Wheel shaft', 6.8, 44, [0, 0, 0]);
  } else {
    const shape = new THREE.Shape(); shape.moveTo(-69, -40); shape.lineTo(69, -40); shape.lineTo(69, 40); shape.lineTo(-69, 40); shape.closePath();
    const cavity = new THREE.Path(); cavity.moveTo(-26, 29); cavity.lineTo(26, 29); cavity.absarc(26, 0, 29, Math.PI / 2, -Math.PI / 2, true); cavity.lineTo(-26, -29); cavity.absarc(-26, 0, 29, -Math.PI / 2, -Math.PI * 1.5, true); shape.holes.push(cavity);
    part(group, 'Pump housing', extrude(shape, 38, 2), colors.dark);
    addSpur(group, 26, -26, 'Drive gear · 26 teeth', 1, colors.brass, 24, 12);
    const follower = addSpur(group, 26, 26, 'Idler gear · 26 teeth', -1, colors.steel, 24, 12); follower.rotation.z = Math.PI / 26;
    const cover = new THREE.Shape(); cover.moveTo(-69, -40); cover.lineTo(69, -40); cover.lineTo(69, 40); cover.lineTo(-69, 40); cover.closePath(); hole(cover, -26, 0, 6.5); hole(cover, 26, 0, 6.5);
    part(group, 'Service cover', extrude(cover, 6, 1), colors.alloy, [0, 0, 26]);
    shaft(group, 'Drive shaft', 5.8, 62, [-26, 0, 0]); shaft(group, 'Idler shaft', 5.8, 46, [26, 0, 0]);
    for (const side of [-1, 1]) { const port = part(group, side > 0 ? 'Outlet port' : 'Inlet port', ringGeometry(13, 8, 20), colors.brass, [side * 76, 0, 0]); port.rotation.y = Math.PI / 2; }
  }
  group.children.forEach((child, index) => {
    const base = child.position.toArray();
    const radial = new THREE.Vector3(...base);
    if (radial.length() < 1) radial.set(0, 0, (index % 2 ? 1 : -1) * 24);
    radial.normalize().multiplyScalar(42);
    // Axial tiers keep concentric gearbox components legible while exploded.
    if (kind === 'planetary') radial.set(base[0] * .32, base[1] * .32, [0, 18, 20, 20, 20, -75, 100, 120, 65, -100][index]);
    child.userData = { ...child.userData, basePosition: base, baseRotation: child.rotation.toArray().slice(0, 3), explode: radial.toArray() };
  });
  return group;
}
export function inspectGroup(group: THREE.Object3D) {
  group.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(group, true), size = box.getSize(new THREE.Vector3());
  let triangles = 0, parts = 0;
  group.traverse(obj => { if (obj instanceof THREE.Mesh) { parts++; triangles += (obj.geometry.index?.count ?? obj.geometry.attributes.position.count) / 3; } });
  return { triangles: Math.round(triangles), parts, dimensions: size.toArray().map(v => Number(v.toFixed(5))) as [number, number, number] };
}