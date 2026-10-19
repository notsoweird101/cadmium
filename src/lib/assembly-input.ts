import { extensionOf, validateFile } from './file-validation';
import { maxUploadBytes } from './catalog';

// Multi-file assemblies retain their source coordinate systems. Offsets use mm
// and XYZ rotations use degrees, applied to each source root before ONE shared
// recenter. Never recenter individual files (that destroys assembly alignment).
export const maxAssemblyFiles = 32;
export type SourceInput = {
  name: string; size: number; unit: 'mm' | 'm' | 'in';
  translation: [number, number, number]; rotation: [number, number, number];
};
export type StoredSource = SourceInput & { path: string; format: string };
export function validateSources(value: unknown): SourceInput[] {
  if (!Array.isArray(value) || !value.length || value.length > maxAssemblyFiles) throw new Error(`Choose 1-${maxAssemblyFiles} files for an assembly.`);
  let total = 0;
  const sources = value.map((v: any) => {
    if (!v || typeof v.name !== 'string' || v.name.length > 180 || /[\u0000-\u001f/\\]/.test(v.name)) throw new Error('Invalid source filename.');
    validateFile(v.name, v.size); total += v.size;
    const unit = v.unit ?? (['GLB', 'GLTF'].includes(extensionOf(v.name)) ? 'm' : 'mm');
    if (!['mm', 'm', 'in'].includes(unit)) throw new Error('Source units must be mm, m or in.');
    const vector = (input: unknown, limit: number): [number, number, number] => {
      const array = input ?? [0, 0, 0];
      if (!Array.isArray(array) || array.length !== 3 || array.some(n => typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > limit)) throw new Error('Invalid assembly placement.');
      return array as [number, number, number];
    };
    return { name: v.name, size: v.size, unit, translation: vector(v.translation, 1e6), rotation: vector(v.rotation, 36000) } as SourceInput;
  });
  if (total > maxUploadBytes) throw new Error('Assembly source files must total 100 MB or less.');
  return sources;
}
