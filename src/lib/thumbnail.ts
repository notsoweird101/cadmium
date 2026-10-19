import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
export async function createThumbnail(buffer: ArrayBuffer): Promise<Blob> {
  const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer, '');
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true }); renderer.setSize(800, 600); renderer.setClearColor('#1c2525');
  const scene = new THREE.Scene(), generator = new THREE.PMREMGenerator(renderer), room = new RoomEnvironment();
  const env = generator.fromScene(room); scene.environment = env.texture;
  scene.add(gltf.scene); scene.add(new THREE.AmbientLight('#ffffff', .6));
  const light = new THREE.DirectionalLight('#ffe9cd', 3); light.position.set(5, 8, 10); scene.add(light);
  const box = new THREE.Box3().setFromObject(gltf.scene), size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const max = Math.max(...size.toArray()), camera = new THREE.PerspectiveCamera(36, 800/600, max / 1000, max * 100);
  camera.position.copy(center).add(new THREE.Vector3(.9, .65, 1.35).normalize().multiplyScalar(max * 2.2)); camera.lookAt(center);
  renderer.render(scene, camera);
  const blob = await new Promise<Blob>((resolve, reject) => renderer.domElement.toBlob(b => b ? resolve(b) : reject(new Error('Could not render a thumbnail.')), 'image/png'));
  gltf.scene.traverse(o => { if (o instanceof THREE.Mesh) { o.geometry.dispose(); (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m.dispose()); } });
  room.dispose(); generator.dispose(); env.dispose(); renderer.dispose(); renderer.forceContextLoss();
  return blob;
}