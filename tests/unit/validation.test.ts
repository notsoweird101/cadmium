import { describe, it, expect } from 'vitest';
import { validateFile, validateSignature } from '../../src/lib/file-validation';
const bytes = (s: string) => new TextEncoder().encode(s);
describe('Upload boundary validation', () => {
  it('rejects unsupported and oversized files', () => { expect(() => validateFile('part.exe', 10)).toThrow('Unsupported'); expect(() => validateFile('part.stl', 104857601)).toThrow('100 MB'); expect(() => validateFile('part.step', 0)).toThrow('empty'); });
  it('accepts allowed uppercase extension at the exact size limit', () => expect(() => validateFile('part.STEP', 104857600)).not.toThrow());
  it('rejects a mismatched STEP signature', () => expect(() => validateSignature('STEP', bytes('<script>bad</script>'), 20)).toThrow('do not match'));
  it('accepts STEP and textual STL headers', () => { expect(() => validateSignature('STEP', bytes('ISO-10303-21;\nHEADER;'), 20)).not.toThrow(); expect(() => validateSignature('STL', bytes('solid test\nfacet normal 0 0 1'), 40)).not.toThrow(); });
  it('checks binary STL length against its triangle count', () => { const a = new Uint8Array(134); new DataView(a.buffer).setUint32(80, 1, true); expect(() => validateSignature('STL', a, 134)).not.toThrow(); expect(() => validateSignature('STL', a, 135)).toThrow(); });
  it('checks the GLB magic, version, and declared byte length', () => { const a = new Uint8Array(20); a.set([0x67,0x6c,0x54,0x46]); const v = new DataView(a.buffer); v.setUint32(4,2,true);v.setUint32(8,20,true); expect(() => validateSignature('GLB', a, 20)).not.toThrow(); expect(() => validateSignature('GLB', a, 30)).toThrow(); });
  it('rejects empty and forged OBJ/PLY/glTF', () => { for (const ext of ['OBJ','PLY','GLTF']) expect(() => validateSignature(ext, bytes('plain text'), 10)).toThrow(); });
});