import { formats, maxUploadBytes } from './catalog';
export function extensionOf(name: string) { return name.split('.').pop()?.toUpperCase() ?? ''; }
export function validateFile(name: string, size: number) {
  if (!formats.includes(extensionOf(name))) throw new Error('Unsupported format. Choose STEP, IGES, BREP, STL, OBJ, PLY, 3MF, FBX or glTF. Export native Fusion archives to STEP first.');
  if (!Number.isFinite(size) || size <= 0) throw new Error('The file is empty.');
  if (size > maxUploadBytes) throw new Error('This file exceeds the 100 MB limit.');
}
// Called in both browser and server; textual signatures are format-specific, not MIME claims.
export function validateSignature(ext: string, bytes: Uint8Array, total: number) {
  const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, '').trimStart();
  const starts = (...values: number[]) => values.every((v, i) => bytes[i] === v);
  let valid = false;
  switch (ext.toUpperCase()) {
    case 'STEP': case 'STP': valid = text.startsWith('ISO-10303-21;'); break;
    case 'IGES': case 'IGS': valid = /^.{72}S\s*\d/m.test(new TextDecoder().decode(bytes)); break;
    case 'BREP': valid = /DBRep_DrawableShape|CASCADE Topology V/.test(text); break;
    case 'GLB': valid = starts(0x67, 0x6c, 0x54, 0x46) && bytes.length >= 12 && new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true) === 2 && new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true) === total; break;
    case 'GLTF': valid = /^\{/.test(text) && /"asset"\s*:/.test(text) && /"version"\s*:\s*"2/.test(text); break;
    case 'STL': valid = (text.startsWith('solid') && /facet\s+normal/.test(text)) || (bytes.length >= 84 && 84 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(80, true) * 50 === total); break;
    case 'OBJ': valid = /^(v|vn|vt|f|o|g|mtllib)\s+/m.test(text); break;
    case 'PLY': valid = text.startsWith('ply') && /format (ascii|binary_little_endian|binary_big_endian)/.test(text); break;
    case '3MF': valid = starts(0x50, 0x4b, 0x03, 0x04); break;
    // ZIP magic is a preliminary container check only. Autodesk must validate
    // native F3D semantics; the browser never pretends to parse this archive.
    case 'F3D': valid = starts(0x50, 0x4b, 0x03, 0x04); break;
    case 'FBX': valid = text.startsWith('Kaydara FBX Binary') || /FBXHeaderExtension\s*:|; FBX/.test(text); break;
  }
  if (!valid) throw new Error(`The file contents do not match the .${ext.toLowerCase()} extension, or the file is damaged.`);
}