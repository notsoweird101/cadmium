import {describe,it,expect,vi} from 'vitest';
import * as THREE from 'three';
import {validateSources} from '../../src/lib/assembly-input';
import {placeAssemblySource,centerAssembly} from '../../src/lib/assembly-geometry';
import {profileInput} from '../../src/lib/profile-input';
import {xrayStyle} from '../../src/lib/render-material';
import {validateSignature} from '../../src/lib/file-validation';
vi.mock('server-only',()=>({}));
import {autodeskConfigured,findStepDerivative} from '../../src/lib/autodesk';
const source={name:'part.step',size:100,unit:'mm',translation:[0,0,0],rotation:[0,0,0]};
describe('assembly input and placement',()=>{
  it('supports 32 source files and rejects 33',()=>{expect(validateSources(Array(32).fill(source))).toHaveLength(32);expect(()=>validateSources(Array(33).fill(source))).toThrow();});
  it.each([[],[{...source,name:'../escape.step'}],[{...source,size:0}],[{...source,translation:[NaN,0,0]}],[{...source,rotation:[0,0]}],[{...source,unit:'ft'}],Array(2).fill({...source,size:60*1024*1024})])('rejects malformed or oversized bundle %j',files=>expect(()=>validateSources(files)).toThrow());
  it('keeps common source coordinates and recenters only once',()=>{
    const group=new THREE.Group();const a=new THREE.Mesh(new THREE.BoxGeometry(10,10,10)),b=a.clone();a.position.x=20;b.position.x=120;
    group.add(placeAssemblySource(a,validateSources([source])[0],0),placeAssemblySource(b,validateSources([source])[0],1));centerAssembly(group);
    const pa=a.getWorldPosition(new THREE.Vector3()),pb=b.getWorldPosition(new THREE.Vector3());expect(pb.x-pa.x).toBeCloseTo(100);expect((pa.x+pb.x)/2).toBeCloseTo(0);
  });
  it('rotates then translates an individual source root',()=>{
    const mesh=new THREE.Mesh(new THREE.BoxGeometry(1,1,1));mesh.position.x=10;
    const p=placeAssemblySource(mesh,validateSources([{...source,translation:[100,0,0],rotation:[0,0,90]}])[0],0);p.updateMatrixWorld(true);
    expect(mesh.getWorldPosition(new THREE.Vector3()).toArray()).toEqual(expect.arrayContaining([100,10,0]));
  });
});
describe('public profile validation',()=>{
  it('normalizes a unique handle separately from display name',()=>expect(profileInput({handle:' Maker_123 ',username:' A Maker ',bio:' Hello '})).toEqual({handle:'maker_123',username:'A Maker',bio:'Hello'}));
  it.each(['a','123user','admin','contains spaces','bad/name','a'.repeat(31)])('rejects invalid handle %s',handle=>expect(()=>profileInput({handle,username:'Maker'})).toThrow());
  it('rejects oversized display names and bios',()=>{expect(()=>profileInput({handle:'maker',username:'x'.repeat(61)})).toThrow();expect(()=>profileInput({handle:'maker',username:'Maker',bio:'x'.repeat(501)})).toThrow();});
});
describe('xray and native archive boundaries',()=>{
  it('uses a uniform double-sided, non-occluding material',()=>{expect(xrayStyle.depthWrite).toBe(false);expect(xrayStyle.depthTest).toBe(false);expect(xrayStyle.side).toBe(THREE.DoubleSide);expect(xrayStyle.opacity).toBeLessThan(.2);});
  it('requires a zip container for preliminary F3D validation',()=>{expect(()=>validateSignature('F3D',new Uint8Array([80,75,3,4]),100)).not.toThrow();expect(()=>validateSignature('F3D',new Uint8Array([1,2,3]),100)).toThrow();});
  it('does not enable Autodesk conversion without configuration',()=>{vi.stubEnv('APS_F3D_ENABLED','false');expect(autodeskConfigured()).toBe(false);vi.unstubAllEnvs();});
  it('finds real STEP derivatives rather than guessing a preview',()=>{expect(findStepDerivative({derivatives:[{children:[{role:'graphics',urn:'urn:example/model.step'}]}]})).toBe('urn:example/model.step');expect(findStepDerivative({children:[{urn:'some-preview.svf'}]})).toBe(null);});
});
