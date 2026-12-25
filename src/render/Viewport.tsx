import { boot, endBoot } from '../lib/boot'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Atmosphere, Stars, type AtmosphereApi } from '@takram/three-atmosphere/r3f'
import { getSunLightColor } from '@takram/three-atmosphere'
import { useEffect, useRef, useState, type FC } from 'react'
import { NoToneMapping, Vector2, Vector3, type Camera, type Points, type WebGLRenderer } from 'three'
import { K_CAL } from '../lib/exposure'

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

// Stars at their real brightness for the pixel they land on. takram draws a
// magnitude -2 star at radiance `intensity` (scene units) in one point; at
// intensity 1 that was ~227,000 cd/m² per pixel, so every star clipped to a
// white single pixel and read as a hot pixel. A star's illuminance (mag 0:
// 2.54e-6 lux) spread over the solid angle of the pixels it covers gives the
// right luminance: ~55 cd/m² for Sirius-class stars on a 4K frame at 35 mm,
// spread over 2x2 pixels (lens PSF and seeing), so the faint ones fall under
// the noise like in a real night shot and the bright ones stay points.
const STAR_PX = 2
const MAG_M2_LUX = 2.54e-6 * Math.pow(10, 0.8)
const _bufSize = new Vector2()
let starPoints: Points | null = null
const setStarScale = (pts: Points | null): void => {
  starPoints = pts
  if (pts == null) return
  pts.onBeforeRender = (renderer: WebGLRenderer, _s, camera: Camera) => {
    const rt = renderer.getRenderTarget()
    const hPx = rt != null ? rt.height : renderer.getDrawingBufferSize(_bufSize).y
    // vertical angle per pixel from the projection (follows zoom and export view offsets)
    const pa = 2 / (Math.abs(camera.projectionMatrix.elements[5]) * Math.max(1, hPx))
    const px = STAR_PX * renderer.getPixelRatio()
    const cd = MAG_M2_LUX / (pa * pa * px * px)
    ;(pts.material as unknown as { intensity: number }).intensity = cd * (1.44 / K_CAL)
  }
}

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

  const drawn = useRef(0)
  useFrame(() => {
    // the start-up screen goes once there is a picture behind it
    if (boot.state === 'done' && ++drawn.current === 2) endBoot()
    const { project } = getState()
    const v = runtime.values
    const date = solarDate(project.year, project.dayOfYear, v.timeOfDay ?? 12, project.values.lon)
    atmoRef.current?.updateByDate(date)
    if (atmoRef.current != null) sunDirection.current.copy(atmoRef.current.sunDirection)
    const tt = atmoRef.current?.textures?.transmittanceTexture
    if (tt != null && atmoRef.current != null) getSunLightColor(tt, camera.position, atmoRef.current.sunDirection, runtime.sunColor)
    // The stars are scene points that the aerial perspective lights like a
    // surface, so in daylight they showed as sunlit dots. A real daytime sky
    // hides every star (only Venus and the Moon show), so draw them only once
    // the sun is below the horizon.
    if (starPoints != null) starPoints.visible = runtime.sunElevation < 0
  }, -1.5)

  return (
    <Atmosphere ref={atmoRef} textures="/assets/atmosphere" correctAltitude>
      {stars && <Stars ref={setStarScale} data="/assets/atmosphere/stars.bin" pointSize={STAR_PX} />}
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
  const [made, setMade] = useState(false)
  const previewScale = useStore(s => s.ui.previewScale)
  const picking = useStore(s => s.ui.focusPick || s.ui.placeSplat || s.ui.placeLife != null)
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
      <div className={picking ? 'viewport-frame picking' : 'viewport-frame'} style={{ width: box.w, height: box.h }} onPointerDownCapture={e => { noteViewportPointer(e); pickSubject(e) }} onContextMenu={viewportMenu} onPointerMoveCapture={lifePointerMove} onPointerUpCapture={lifePointerUp} onPointerLeave={lifePointerLeave} onWheelCapture={lifeWheel}>
        <Canvas
          gl={{ depth: false, antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: false, toneMapping: NoToneMapping }}
          camera={{ near: 1, far: 1e7, fov: 50 }}
          dpr={dpr}
          // a new size means new buffers for every effect: once the dragging stops (the style sheet stretches the picture until then)
          resize={{ debounce: { scroll: 50, resize: made ? 180 : 0 } }}
          onCreated={({ gl }) => { gl.toneMapping = NoToneMapping; setMade(true) }}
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
