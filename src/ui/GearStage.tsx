// The live 3D view of a lens or camera, in the same studio light as the pictures.

import { ContactShadows, OrbitControls } from '@react-three/drei'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef, type FC } from 'react'
import { Group, PCFShadowMap, Vector3 } from 'three'

import { disposeModel, studioEnvironment } from './gear/studio'

export const TRADEMARKS = 'Product names are trademarks of their owners and only say what is simulated. DCLScape is not affiliated with or endorsed by them.'

const Studio: FC = () => {
  const gl = useThree(s => s.gl)
  const scene = useThree(s => s.scene)
  useEffect(() => {
    const t = studioEnvironment(gl)
    scene.environment = t
    scene.environmentIntensity = 1.6
    return () => { scene.environment = null; t.dispose() }
  }, [gl, scene])
  return null
}

const Turntable: FC<{ model: Group; yaw: number }> = ({ model, yaw }) => {
  const ref = useRef<Group>(null)
  const t = useRef(0)
  // sways around the front, so what makes it recognisable stays in view (dragging turns it all the way)
  useFrame((_, dt) => { t.current += Math.min(dt, 0.1); if (ref.current != null) ref.current.rotation.y = yaw - 0.75 * Math.sin(t.current * 0.22) })
  useEffect(() => () => disposeModel(model), [model])
  const s = model.userData.size as Vector3
  // fits however far it has turned
  const fit = 2.2 / Math.max(Math.hypot(s.x, s.z), s.y * 1.5)
  return (
    <>
      <group ref={ref} rotation={[0, yaw, 0]} scale={fit}><primitive object={model} /></group>
      <ContactShadows key={model.uuid} position={[0, -s.y / 2 * fit - 0.002, 0]} opacity={0.75} scale={4} blur={1.6} far={1.2} resolution={512} />
    </>
  )
}

export const GearStage: FC<{ model: Group; yaw?: number }> = ({ model, yaw = 0.6 }) => (
  <Canvas shadows={{ type: PCFShadowMap }} dpr={[1, 2]} camera={{ position: [0, 1.15, 5.2], fov: 24 }} gl={{ localClippingEnabled: true, antialias: true }}>
    <color attach="background" args={['#101216']} />
    <Studio />
    <directionalLight position={[-2.4, 3.6, 2.6]} intensity={3.4} color="#fff6ea" castShadow shadow-mapSize={[2048, 2048]} shadow-bias={-0.0004} shadow-normalBias={0.004} shadow-radius={5}>
      <orthographicCamera attach="shadow-camera" args={[-1.4, 1.4, 1.4, -1.4, 0.5, 9]} />
    </directionalLight>
    <Turntable model={model} yaw={yaw} />
    <OrbitControls enablePan={false} minDistance={1.8} maxDistance={9} />
  </Canvas>
)
