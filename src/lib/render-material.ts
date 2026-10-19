import * as THREE from 'three';

// X-ray is an inspection override, not alpha applied to the original metal.
// Uniform additive transmission avoids order-dependent opaque intersections and
// applies equally to imported meshes with multiple material groups/textures.
export const xrayStyle = {
  color: '#79bcc8', opacity: 0.13, transparent: true, depthWrite: false,
  depthTest: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  toneMapped: false, fog: false,
};
