import * as THREE from 'three';
import type { SourceInput } from './assembly-input';

export function placeAssemblySource(loaded: THREE.Object3D, input: SourceInput, index: number) {
  const placement = new THREE.Group();
  placement.name = `${index + 1}. ${input.name}`;
  placement.userData.sourceIndex = index;
  placement.position.fromArray(input.translation);
  placement.rotation.set(...input.rotation.map(THREE.MathUtils.degToRad) as [number, number, number]);
  loaded.traverse(object => {
    if (object instanceof THREE.Mesh) {
      object.name = `${input.name} / ${object.name || 'Part'}`;
      object.userData.sourceIndex = index;
    }
  });
  placement.add(loaded);
  return placement;
}
export function centerAssembly(group: THREE.Group) {
  group.updateMatrixWorld(true);
  const center = new THREE.Box3().setFromObject(group).getCenter(new THREE.Vector3());
  // Apply a single common translation, preserving all relative source positions.
  group.children.forEach(child => child.position.sub(center));
  group.updateMatrixWorld(true);
  return center;
}
