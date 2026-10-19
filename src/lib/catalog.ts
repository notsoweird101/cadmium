export type SampleKind = 'planetary' | 'spur' | 'bevel' | 'bearing' | 'worm' | 'pump';
export type ModelRecord = {
  id: string; title: string; description: string; category: string;
  kind?: SampleKind; tags: string[]; parts: number; dimensions: [number, number, number];
  color: string; featured?: boolean; glb_path?: string; original_path?: string;
  original_format?: string; file_size?: number; tri_count?: number; part_count?: number; owner_id?: string;
  source_files?: import('./assembly-input').StoredSource[];
  visibility?: 'private' | 'unlisted' | 'public'; created_at?: string; thumbnail_path?: string; thumbnail_url?: string;
};

// Original procedural educational assets, not manufacturing-certified CAD.
// All sample dimensions are design parameters in mm, never vendor specifications.
export const samples: ModelRecord[] = [
  { id: 'planetary-gearbox', kind: 'planetary', title: 'Planetary gearbox',
    description: 'One sun. Three planets. A beautifully balanced system. Take apart an original 24 / 18 / 60-tooth planetary mechanism and see how the whole works together.',
    category: 'Assemblies', tags: ['Gears', 'Motion', 'Featured'], parts: 10, dimensions: [148, 148, 70], color: '#b99167', featured: true },
  { id: 'spur-gear-pair', kind: 'spur', title: 'Spur gear pair',
    description: 'The beginning of a thousand machines. Explore two involute profiles with a 2:1 transmission ratio, a 20° pressure angle, and a shared module of 2 mm.',
    category: 'Gears', tags: ['Gears', 'Motion'], parts: 4, dimensions: [160, 86, 38], color: '#94a5a4' },
  { id: 'ball-bearing', kind: 'bearing', title: 'Deep-groove bearing',
    description: 'Small friction. Big possibilities. Inspect the races, rolling elements, and split cage of an original illustrative radial ball bearing.',
    category: 'Components', tags: ['Bearings', 'Precision'], parts: 12, dimensions: [100, 100, 26], color: '#a9b4c2' },
  { id: 'bevel-gear-set', kind: 'bevel', title: 'Bevel gear set',
    description: 'A different angle on transmission. An educational visualization of a right-angle gear set, with separate shafts and selectable components.',
    category: 'Gears', tags: ['Gears', 'Motion'], parts: 4, dimensions: [112, 100, 90], color: '#ad8560' },
  { id: 'worm-drive', kind: 'worm', title: 'Worm drive',
    description: 'A slow revolution. Follow a single-start helical worm alongside its wheel in this original motion study. Tooth contact is illustrative, not production conjugate geometry.',
    category: 'Gears', tags: ['Gears', 'Motion'], parts: 4, dimensions: [128, 114, 78], color: '#c39a58' },
  { id: 'gear-pump', kind: 'pump', title: 'Precision gear pump',
    description: 'Purpose, in every part. Open an original compact pump study to reveal its paired gears, housing, cover, and inlet connections.',
    category: 'Assemblies', tags: ['Assemblies', 'Gears'], parts: 8, dimensions: [152, 98, 65], color: '#859991' },
];
export const findSample = (id: string) => samples.find(m => m.id === id);
export const formats = ['STEP', 'STP', 'IGES', 'IGS', 'BREP', 'STL', 'OBJ', 'PLY', '3MF', 'FBX', 'GLTF', 'GLB', 'F3D'];
export const maxUploadBytes = 100 * 1024 * 1024;
export const formatBytes = (bytes: number) => bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;