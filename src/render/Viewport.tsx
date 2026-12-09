import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Atmosphere, Stars, type AtmosphereApi } from '@takram/three-atmosphere/r3f'
import { getSunLightColor } from '@takram/three-atmosphere'
import { useEffect, useRef, useState, type FC } from 'react'
import { NoToneMapping, Vector3 } from 'three'

import { World } from './World'
import { CameraRig } from './CameraRig'
import { Effects } from './Effects'
import { getState, useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { solarDate } from '../lib/geo'
import { RESOLUTIONS } from '../lib/bodies'
import { pickSubject } from '../ui/Hud'
import { lifePointerLeave, lifePointerMove, lifePointerUp, lifeWheel } from '../ui/lifePlacement'
import { r3f } from './exporter'
import { noteViewportPointer, viewportMenu } from '../ui/menus'
import { Traffic } from './Traffic'
import { GroundTraffic } from './GroundTraffic'
import { SearchOutlineOverlay, SearchOutlineUpdater } from './SearchOutline'
import { AnnotationOverlay, AnnotationUpdater } from './AnnotationLayer'

const SceneContents: FC = () => {
  const atmoRef = useRef<AtmosphereApi>(null)
  const sunDirection = useRef(new Vector3())
  const stars = useStore(s => s.project.stars)
  const advance = useThree(s => s.advance)
  const scene = useThree(s => s.scene)
  const camera = useThree(s => s.camera)

  const get = useThree(s => s.get)
  useEffect(() => {
    runtime.advance = (ts: number) => advance(ts, true)
    runtime.scene = scene
    r3f.current = {
      setFrameloop: f => get().setFrameloop(f),
      setSize: (w, h) => get().setSize(w, h),
      setDpr: d => get().setDpr(d),
      getSize: () => ({ width: get().size.width, height: get().size.height }),
      getDpr: () => get().viewport.dpr,
    }
  }, [advance, scene, get])

  useFrame(() => {
    const { project } = getState()
    const v = runtime.values
    const date = solarDate(project.year, project.dayOfYear, v.timeOfDay ?? 12, project.values.lon)
    atmoRef.current?.updateByDate(date)
    if (atmoRef.current != null) sunDirection.current.copy(atmoRef.current.sunDirection)
    const tt = atmoRef.current?.textures?.transmittanceTexture
    if (tt != null && atmoRef.current != null) getSunLightColor(tt, camera.position, atmoRef.current.sunDirection, runtime.sunColor)
  }, -1.5)

  return (
    <Atmosphere ref={atmoRef} textures="/assets/atmosphere" correctAltitude>
      {stars && <Stars data="/assets/atmosphere/stars.bin" />}
      <World />
      <CameraRig />
      <SearchOutlineUpdater />
      <AnnotationUpdater />
      <Traffic />
      <GroundTraffic />
      <Effects sunDirection={sunDirection} />
    </Atmosphere>
  )
}

export const Viewport: FC<{ children?: React.ReactNode }> = ({ children }) => {
  const wrapRef = useRef<HTMLDivElement>(null)
  const resId = useStore(s => s.project.resolutionId)
  const res = RESOLUTIONS.find(r => r.id === resId) ?? RESOLUTIONS[0]
  const [box, setBox] = useState({ w: 800, h: 450 })
  const previewScale = useStore(s => s.ui.previewScale)
  const dpr = Math.min(window.devicePixelRatio, 1.5) * previewScale

  useEffect(() => {
    const el = wrapRef.current
    if (el == null) return
    const ro = new ResizeObserver(() => {
      const W = el.clientWidth - 24, H = el.clientHeight - 24
      const a = res.w / res.h
      const w = Math.min(W, H * a)
      setBox({ w: Math.floor(w), h: Math.floor(w / a) })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [res.w, res.h])

  return (
    <div className="viewport-wrap" ref={wrapRef}>
      <div className="viewport-frame" style={{ width: box.w, height: box.h }} onPointerDownCapture={e => { noteViewportPointer(e); pickSubject(e) }} onContextMenu={viewportMenu} onPointerMoveCapture={lifePointerMove} onPointerUpCapture={lifePointerUp} onPointerLeave={lifePointerLeave} onWheelCapture={lifeWheel}>
        <Canvas
          gl={{ depth: false, antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: false, toneMapping: NoToneMapping }}
          camera={{ near: 1, far: 1e7, fov: 50 }}
          dpr={dpr}
          onCreated={({ gl }) => { gl.toneMapping = NoToneMapping }}
        >
          <SceneContents />
        </Canvas>
        <SearchOutlineOverlay />
        <AnnotationOverlay />
        {children}
      </div>
    </div>
  )
}
