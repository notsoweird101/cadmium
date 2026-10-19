import { describe, it, expect } from 'vitest';
import { buildSample, gearOutline, inspectGroup } from '../../src/lib/geometry';
import { samples } from '../../src/lib/catalog';
describe('Original sample geometry', () => {
  for (const sample of samples) it(`${sample.title}: named, finite, nonempty geometry`, () => {
    const object = buildSample(sample.kind!), stats = inspectGroup(object);
    expect(stats.parts).toBe(sample.parts); expect(stats.triangles).toBeGreaterThan(1000);
    expect(stats.dimensions.every(v => Number.isFinite(v) && v > 0)).toBe(true);
    expect(new Set(object.children.map(p => p.name)).size).toBe(stats.parts);
    expect(object.children.every(p => p.userData.explode?.length === 3)).toBe(true);
  });
  it('involute profile has the requested tip and root radii', () => {
    const radii = gearOutline({ teeth: 24, module: 2, pressureAngle: 20 }).map(p => p.length());
    expect(Math.max(...radii)).toBeCloseTo(26, 8); expect(Math.min(...radii)).toBeCloseTo(21.5, 8);
  });
  it('spur gear ratio and center distance match tooth counts', () => {
    const [a, b] = buildSample('spur').children;
    expect(a.position.distanceTo(b.position)).toBe(60); expect(a.userData.gearRatio / b.userData.gearRatio).toBe(-2);
  });
  it('planetary velocities satisfy Willis equation with fixed annulus', () => {
    const g = buildSample('planetary'); const sun = g.children[1], planet = g.children[2], carrier = g.children[6];
    const ws = sun.userData.gearRatio, wc = carrier.userData.gearRatio, wp = planet.userData.gearRatio;
    expect((ws - wc) * 24 + (0 - wc) * 60).toBeCloseTo(0, 10);
    expect((ws - wc) * 24 + (wp - wc) * 18).toBeCloseTo(0, 10);
    expect(planet.userData.orbitRatio).toBe(wc);
  });
});