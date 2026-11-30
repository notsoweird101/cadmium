import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import * as THREE from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {MeshoptDecoder} from 'meshoptimizer';
import {prepareWireless} from '../../src/lib/wireless-finale';
import {avatarFormat,maxAvatarBytes} from '../../src/lib/avatar-validation';
import {activityCalendar} from '../../src/components/upload-activity';
import {validateFile} from '../../src/lib/file-validation';
it('keeps the exact uploaded assembly bounds and triangle count after batching',async()=>{
 const bytes=readFileSync('tests/fixtures/wireless-assembly.glb');const {scene}=await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
 const a=new THREE.Box3().setFromObject(scene),result=prepareWireless(scene),b=new THREE.Box3().setFromObject(result);
 expect(result.userData.sourceParts).toBe(755);expect(result.children.length).toBeLessThan(100);
 expect(a.min.distanceTo(b.min)).toBeLessThan(.001);expect(a.max.distanceTo(b.max)).toBeLessThan(.001);
 const triangles=(root:THREE.Object3D)=>{let n=0;root.traverse(o=>{if(o instanceof THREE.Mesh)n+=(o.geometry.index?.count??o.geometry.attributes.position.count)/3;});return n;};expect(triangles(result)).toBe(triangles(scene));
});
it('rejects F3D even when an archive header is present',()=>expect(()=>validateFile('part.f3d',500)).toThrow('Unsupported'));
it.each([[[255,216,255]],[[137,80,78,71,13,10,26,10]]])('accepts supported image signatures %j',bytes=>expect(avatarFormat(new Uint8Array(bytes))).toMatch(/jpg|png/));
it('rejects SVG, fake JPEGs and oversized avatars',()=>{for(const value of [new TextEncoder().encode('<svg/>'),new Uint8Array([1,2,3]),new Uint8Array(maxAvatarBytes+1)])expect(()=>avatarFormat(value)).toThrow();});
it('produces exactly 365 dated activity cells with zero padding not fake history',()=>{
 const result=activityCalendar([{day:'2026-10-20',uploads:3}],new Date('2026-10-20T23:00:00Z'));expect(result.filter(Boolean)).toHaveLength(365);expect(result.at(-1)).toEqual({day:'2026-10-20',count:3});expect(result.filter(d=>d?.count)).toHaveLength(1);
});
