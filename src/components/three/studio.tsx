'use client';
import { Environment, Lightformer } from '@react-three/drei';
export function Studio({ warm = false }: { warm?: boolean }) {
  return <>
    <ambientLight intensity={.45} />
    <directionalLight position={[6, 10, 8]} intensity={3.2} color={warm ? '#ffe8cb' : '#e5efff'} />
    <directionalLight position={[-5, 1, -5]} intensity={2} color="#789eab" />
    <Environment resolution={128}>
      <Lightformer form="rect" intensity={5} color="#fff0d9" scale={[14, 4, 1]} position={[0, 6, 5]} rotation-x={Math.PI / 2} />
      <Lightformer form="rect" intensity={4} color="#c8e4ef" scale={[3, 10, 1]} position={[-7, 0, 1]} rotation-y={Math.PI / 2} />
      <Lightformer form="rect" intensity={3} color="#fff8ef" scale={[2, 12, 1]} position={[7, 1, 1]} rotation-y={-Math.PI / 2} />
      <Lightformer form="ring" intensity={2} color="#f4b66c" scale={8} position={[0, 0, -8]} />
    </Environment>
  </>;
}