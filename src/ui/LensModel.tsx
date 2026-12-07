// Stylised, procedurally built 3D lens. Its proportions, ring colours,
// front element, iris shape and internal glass are all derived from the
// LensSpec, so editing a lens visibly reshapes the model.

import { useEffect, useState, type FC } from 'react'
import {
  ACESFilmicToneMapping, AmbientLight, BufferGeometry, Color, CylinderGeometry, DirectionalLight, DoubleSide, Group,
  LatheGeometry, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, Plane,
  PMREMGenerator, Scene, Shape, ShapeGeometry, SRGBColorSpace, Vector2, Vector3, WebGLRenderer, Path, TorusGeometry,
  type Material,
} from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'

import type { LensSpec } from '../lib/lenses'

const BARREL: Record<LensSpec['barrel'], { color: string; metal: number; rough: number }> = {
  black: { color: '#1b1c1f', metal: 0.4, rough: 0.55 },
  silver: { color: '#b9bcc2', metal: 1, rough: 0.28 },
  white: { color: '#e9e8e4', metal: 0.1, rough: 0.45 },
  bronze: { color: '#7a5a34', metal: 1, rough: 0.35 },
}

export interface LensModelOptions {
  cutaway?: boolean
  tstop?: number
}

function irisGeometry(rOuter: number, rOpen: number, blades: number, curvature: number): BufferGeometry {
  const shape = new Shape()
  shape.absarc(0, 0, rOuter, 0, Math.PI * 2, false)
  const hole = new Path()
  const n = blades < 3 ? 64 : blades
  const steps = blades < 3 ? 64 : blades * 8
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2
    let r = rOpen
    if (blades >= 3) {
      const seg = (Math.PI * 2) / n
      const d = ((a % seg) + seg) % seg - seg / 2
      r = rOpen * (Math.cos(Math.PI / n) / Math.cos(d))
      r = r + (rOpen - r) * curvature
    }
    const x = Math.cos(a) * r, y = Math.sin(a) * r
    if (i === 0) hole.moveTo(x, y)
    else hole.lineTo(x, y)
  }
  shape.holes.push(hole)
  return new ShapeGeometry(shape, 48)
}

// Knurled ring: radius modulated around the circumference.
function knurledRing(r: number, h: number, ridges: number, depth: number): BufferGeometry {
  const g = new CylinderGeometry(r, r, h, ridges * 4, 1, true)
  const pos = g.attributes.position
  const v = new Vector3()
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i)
    const a = Math.atan2(v.z, v.x)
    const k = 1 + depth * (Math.sin(a * ridges) > 0 ? 1 : 0)
    pos.setXYZ(i, v.x * k, v.y, v.z * k)
  }
  g.computeVertexNormals()
  return g
}

export function buildLensModel(spec: LensSpec, opts: LensModelOptions = {}): Group {
  const group = new Group()
  const isDrone = spec.maker === 'Aerial'
  const focalMid = Math.sqrt(spec.focalMin * spec.focalMax)
  const zoom = spec.focalMax > spec.focalMin * 1.05
  const ana = spec.kind === 'anamorphic'
  const fish = spec.kind === 'fisheye'
  // proportions (scene units ~ decimetres)
  let len = Math.min(2.8, 0.55 + Math.log2(Math.max(focalMid, 4)) * 0.22 + (zoom ? 0.6 : 0) + (ana ? 0.35 : 0))
  let rad = Math.min(0.62, 0.34 + (focalMid / spec.tStopMin) * 0.004 + (ana ? 0.08 : 0))
  if (isDrone) { len *= 0.55; rad *= 0.7 }
  const frontR = rad * (fish ? 1.25 : focalMid < 24 ? 1.15 : 1.0)
  const b = BARREL[spec.barrel]
  const clip = opts.cutaway === true ? [new Plane(new Vector3(0, 0, -1), 0)] : []
  const metal = new MeshStandardMaterial({ color: b.color, metalness: b.metal, roughness: b.rough, clippingPlanes: clip, side: DoubleSide })
  const rubber = new MeshStandardMaterial({ color: '#0d0d0f', metalness: 0, roughness: 0.9, clippingPlanes: clip, side: DoubleSide })
  const accent = new MeshStandardMaterial({ color: spec.accent, metalness: 0.3, roughness: 0.35, emissive: new Color(spec.accent).multiplyScalar(0.25), clippingPlanes: clip })
  const coat = new Color(spec.coatingColor)
  const glass = new MeshPhysicalMaterial({
    color: '#0a1220', metalness: 0, roughness: 0.02, clearcoat: 1, clearcoatRoughness: 0.02,
    iridescence: 1, iridescenceIOR: 1.8, iridescenceThicknessRange: [200, 700],
    sheen: 1, sheenColor: coat, sheenRoughness: 0.25, transparent: true, opacity: 0.86,
    emissive: coat.clone().multiplyScalar(0.12), clippingPlanes: clip,
  })

  // barrel profile (lathe around Y, then rotated so the lens points +Z)
  const pts: Vector2[] = []
  const mountR = rad * 0.72
  pts.push(new Vector2(mountR * 0.85, -0.05))
  pts.push(new Vector2(mountR, 0))
  pts.push(new Vector2(mountR, 0.12))
  pts.push(new Vector2(rad * 0.95, 0.16))
  pts.push(new Vector2(rad * 0.95, len * 0.75))
  pts.push(new Vector2(frontR, len * 0.88))
  pts.push(new Vector2(frontR * 1.04, len))
  pts.push(new Vector2(frontR * 0.9, len + 0.02))
  const barrel = new Mesh(new LatheGeometry(pts, 96), metal)
  group.add(barrel)

  // rings: focus (knurled), iris, zoom, accent
  const ring = (y: number, h: number, r: number, mat: Material, ridges = 0): void => {
    const g = ridges > 0 ? knurledRing(r, h, ridges, 0.03) : new CylinderGeometry(r, r, h, 96, 1, true)
    const m = new Mesh(g, mat)
    m.position.y = y
    group.add(m)
  }
  ring(len * 0.35, len * 0.16, rad * 1.0, rubber, 60)
  if (zoom) ring(len * 0.58, len * 0.14, rad * 1.0, rubber, 40)
  ring(len * 0.18, len * 0.05, rad * 0.99, metal, 30)
  const acc = new Mesh(new TorusGeometry(rad * 0.97, 0.012, 8, 96), accent)
  acc.rotation.x = Math.PI / 2
  acc.position.y = len * 0.7
  group.add(acc)
  // focus scale ticks
  const tickMat = new MeshBasicMaterial({ color: '#f2f2f2', clippingPlanes: clip })
  for (let i = 0; i < 9; i++) {
    const a = -0.5 + i * 0.12
    const tick = new Mesh(new CylinderGeometry(0.004, 0.004, i % 2 === 0 ? 0.05 : 0.03, 4), tickMat)
    tick.position.set(Math.sin(a) * rad * 1.035, len * 0.27, Math.cos(a) * rad * 1.035)
    group.add(tick)
  }
  if (ana) {
    // anamorphic red/blue "A" ring band + squeeze badge
    const band = new Mesh(new TorusGeometry(rad * 1.0, 0.02, 8, 96), new MeshStandardMaterial({ color: spec.streakColor, emissive: new Color(spec.streakColor).multiplyScalar(0.6), clippingPlanes: clip }))
    band.rotation.x = Math.PI / 2
    band.position.y = len * 0.8
    group.add(band)
  }

  // front element
  const frontY = len - 0.02
  if (ana) {
    // cylindrical front element: a vertical cylinder section, looks oval head-on
    const cyl = new Mesh(new CylinderGeometry(frontR * 0.85, frontR * 0.85, frontR * 1.6, 48, 1, false, -0.5, 1.0), glass)
    cyl.rotation.z = Math.PI / 2
    cyl.rotation.y = Math.PI / 2
    cyl.position.y = frontY - frontR * 0.55
    cyl.scale.set(1, 1, 0.55)
    group.add(cyl)
  } else {
    const domeH = fish ? 0.45 : 0.12
    const dome = new Mesh(new LatheGeometry(Array.from({ length: 12 }, (_, i) => {
      const u = i / 11
      return new Vector2(Math.sin(u * Math.PI / 2) * frontR * 0.9, frontY + Math.cos(u * Math.PI / 2) * domeH - domeH * 0.5)
    }).reverse(), 64), glass)
    group.add(dome)
  }

  // internal optics: visible in cutaway and faintly through the glass
  const elements = Math.round(Math.min(20, 6 + Math.log2(focalMid) + (zoom ? 6 : 0) + (ana ? 4 : 0)))
  const innerGlass = new MeshPhysicalMaterial({ color: coat, metalness: 0, roughness: 0.05, transparent: true, opacity: 0.2, depthWrite: false, emissive: coat.clone().multiplyScalar(0.3), side: DoubleSide })
  for (let i = 0; i < elements; i++) {
    const u = (i + 0.5) / elements
    const y = 0.15 + u * (len - 0.3)
    const r = rad * (0.55 + 0.35 * Math.sin(u * Math.PI)) * (u > 0.8 ? frontR / rad : 1)
    const convex = (i * 7) % 3 !== 0
    const th = 0.02 + 0.03 * ((i * 13) % 5) / 5
    const prof = Array.from({ length: 8 }, (_, j) => {
      const t = j / 7
      const bulge = convex ? Math.cos(t * Math.PI / 2) * th : (1 - Math.cos(t * Math.PI / 2)) * th
      return new Vector2(t * r, y + bulge)
    })
    const el = new Mesh(new LatheGeometry(prof, 48), innerGlass)
    el.visible = opts.cutaway === true
    if (ana && u > 0.6) el.scale.set(1, 1, 0.6)
    group.add(el)
  }

  // iris
  const T = opts.tstop ?? spec.tStopMin
  const open = Math.max(0.08, Math.min(1, spec.tStopMin / T))
  const iris = new Mesh(irisGeometry(rad * 0.8, rad * 0.75 * open, spec.irisBlades, spec.bladeCurvature), new MeshStandardMaterial({ color: '#2a2b2f', metalness: 0.8, roughness: 0.3, side: DoubleSide, clippingPlanes: clip }))
  iris.rotation.x = -Math.PI / 2
  iris.position.y = len * 0.5
  group.add(iris)

  group.rotation.x = Math.PI / 2 // point along +Z
  group.position.z = -len / 2
  const holder = new Group()
  holder.add(group)
  holder.userData.length = len
  holder.userData.radius = frontR
  return holder
}

// --- thumbnail renderer --------------------------------------------------------

let thumbRenderer: WebGLRenderer | null = null
let thumbScene: Scene | null = null
const thumbCache = new Map<string, string>()

function getThumbRenderer(): { r: WebGLRenderer; s: Scene } {
  if (thumbRenderer == null || thumbScene == null) {
    thumbRenderer = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
    thumbRenderer.localClippingEnabled = true
    thumbRenderer.toneMapping = ACESFilmicToneMapping
    thumbRenderer.outputColorSpace = SRGBColorSpace
    thumbScene = new Scene()
    const pm = new PMREMGenerator(thumbRenderer)
    thumbScene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture
    thumbScene.add(new AmbientLight('#ffffff', 0.3))
    const key = new DirectionalLight('#ffffff', 2.2)
    key.position.set(3, 4, 5)
    thumbScene.add(key)
    const rim = new DirectionalLight('#7fb0ff', 2.5)
    rim.position.set(-4, 2, -3)
    thumbScene.add(rim)
  }
  return { r: thumbRenderer, s: thumbScene }
}

export function renderLensThumb(spec: LensSpec, size: number): string {
  const key = JSON.stringify(spec) + size
  const cached = thumbCache.get(key)
  if (cached != null) return cached
  const { r, s } = getThumbRenderer()
  r.setSize(size, Math.round(size * 0.62), false)
  const model = buildLensModel(spec)
  model.rotation.y = -0.75
  model.rotation.x = 0.18
  s.add(model)
  const cam = new PerspectiveCamera(28, 1 / 0.62, 0.1, 100)
  const L = model.userData.length as number
  cam.position.set(0, 0.25, Math.max(3.2, L * 2.1))
  cam.lookAt(0, 0, 0)
  r.render(s, cam)
  const url = r.domElement.toDataURL('image/png')
  s.remove(model)
  model.traverse(o => {
    if (o instanceof Mesh) { o.geometry.dispose(); (o.material as Material).dispose() }
  })
  thumbCache.set(key, url)
  return url
}

export const LensThumb: FC<{ spec: LensSpec; size?: number }> = ({ spec, size = 220 }) => {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    const id = requestAnimationFrame(() => setUrl(renderLensThumb(spec, size)))
    return () => cancelAnimationFrame(id)
  }, [spec, size])
  return <div className="lens-thumb">{url != null && <img src={url} alt={spec.name} draggable={false} />}</div>
}
