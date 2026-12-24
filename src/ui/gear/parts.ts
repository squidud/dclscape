// Building blocks for the 3D camera and lens models. Everything is in millimetres;
// a model's front looks along +Z. No maker's logo appears on any model.

import {
  AdditiveBlending, BufferAttribute, BufferGeometry, CanvasTexture, Color, DoubleSide, FrontSide, Group, Mesh, MeshBasicMaterial, MeshPhysicalMaterial,
  MeshStandardMaterial, Path, PlaneGeometry, Quaternion, RepeatWrapping, Shape, ShapeGeometry, SRGBColorSpace, Vector3, type Material, type Object3D, type Plane, type Texture,
} from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'

type P2 = [number, number]

// --- geometry ---------------------------------------------------------------

function strip(profile: P2[], seg: number, smooth: boolean): BufferGeometry {
  // profile: [z, r] from rear to front, turned around the Z axis
  const n = profile.length - 1
  const normals: P2[] = []
  for (let i = 0; i < n; i++) {
    const dz = profile[i + 1][0] - profile[i][0], dr = profile[i + 1][1] - profile[i][1]
    const l = Math.hypot(dz, dr) || 1
    normals.push([-dr / l, dz / l]) // [nz, nr]
  }
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], idx: number[] = []
  const z0 = profile[0][0], span = profile[n][0] - z0 || 1
  for (let i = 0; i < n; i++) {
    for (let e = 0; e < 2; e++) {
      const [z, r] = profile[i + e]
      let nn = normals[i]
      if (smooth) {
        const o = normals[Math.max(0, Math.min(n - 1, i + (e === 0 ? -1 : 1)))]
        const m = Math.hypot(nn[0] + o[0], nn[1] + o[1]) || 1
        nn = [(nn[0] + o[0]) / m, (nn[1] + o[1]) / m]
      }
      for (let k = 0; k <= seg; k++) {
        const a = k / seg * Math.PI * 2, c = Math.cos(a), s = Math.sin(a)
        pos.push(c * r, s * r, z)
        nor.push(c * nn[1], s * nn[1], nn[0])
        uv.push(k / seg, (z - z0) / span)
      }
    }
    const b = i * 2 * (seg + 1)
    for (let k = 0; k < seg; k++) {
      const p = b + k, q = p + seg + 1
      idx.push(p, p + 1, q, q, p + 1, q + 1)
    }
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3))
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2))
  g.setIndex(idx)
  return g
}

/** a turned part with softened edges: [z, r] profile, rear to front */
export function turned(p: P2[], bevel = 0.5, seg = 96): BufferGeometry {
  const out: P2[] = [p[0]]
  for (let i = 1; i < p.length - 1; i++) {
    const a = p[i - 1], b = p[i], c = p[i + 1]
    const la = Math.hypot(a[0] - b[0], a[1] - b[1]), lc = Math.hypot(c[0] - b[0], c[1] - b[1])
    const d = Math.min(bevel, la * 0.45, lc * 0.45)
    if (d < 0.02) { out.push(b); continue }
    const s: P2 = [b[0] + (a[0] - b[0]) / la * d, b[1] + (a[1] - b[1]) / la * d]
    const e: P2 = [b[0] + (c[0] - b[0]) / lc * d, b[1] + (c[1] - b[1]) / lc * d]
    for (let t = 0; t <= 4; t++) {
      const u = t / 4, v = 1 - u
      out.push([v * v * s[0] + 2 * u * v * b[0] + u * u * e[0], v * v * s[1] + 2 * u * v * b[1] + u * u * e[1]])
    }
  }
  out.push(p[p.length - 1])
  return strip(out, seg, false)
}

/** spherical cap; sag > 0 bulges to the front */
export function cap(r: number, sag: number, z: number, seg = 72): BufferGeometry {
  const pts: P2[] = []
  const s = Math.abs(sag) < 0.01 ? 0.01 : sag
  const R = (r * r + s * s) / (2 * s)
  for (let i = 0; i <= 20; i++) {
    const x = r * (1 - i / 20)
    pts.push([z + (R - Math.sign(R) * Math.sqrt(Math.max(R * R - x * x, 0))) * -1 + s, x])
  }
  return strip(pts, seg, true)
}

/** a ring with teeth or ribs standing proud of r */
export function ribbed(z0: number, z1: number, r: number, n: number, depth: number, duty = 0.55, slope = 0.18): BufferGeometry {
  const ring: P2[] = []
  for (let i = 0; i < n; i++) {
    const a = i / n
    const w = duty / n, s = slope / n
    ring.push([a, r], [a + s, r + depth], [a + w, r + depth], [a + w + s, r])
  }
  const pos: number[] = [], idx: number[] = []
  const quad = (a: number[], b: number[], c: number[], d: number[]): void => { const i = pos.length / 3; pos.push(...a, ...b, ...c, ...d); idx.push(i, i + 1, i + 2, i, i + 2, i + 3) }
  const at = (p: P2, z: number, dr = 0): number[] => { const t = p[0] * Math.PI * 2, q = p[1] + dr; return [Math.cos(t) * q, Math.sin(t) * q, z] }
  const ch = Math.min(0.35, (z1 - z0) * 0.08)
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q: P2 = i + 1 < ring.length ? ring[i + 1] : [ring[0][0] + 1, ring[0][1]]
    quad(at(p, z0 + ch), at(q, z0 + ch), at(q, z1 - ch), at(p, z1 - ch))
    quad(at(p, z1 - ch), at(q, z1 - ch), at(q, z1, -ch), at(p, z1, -ch))
    quad(at(p, z0, -ch), at(q, z0, -ch), at(q, z0 + ch), at(p, z0 + ch))
    const ip: P2 = [p[0], r - 3], iq: P2 = [q[0], r - 3]
    quad(at(p, z1, -ch), at(q, z1, -ch), at(iq, z1), at(ip, z1))
    quad(at(ip, z0), at(iq, z0), at(q, z0, -ch), at(p, z0, -ch))
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

export interface Section { z: number; w: number; h: number; x?: number; y?: number; n?: number }

/** a smooth hull through rounded cross-sections along Z (n: 2 = ellipse, higher = boxier) */
export function loft(sections: Section[], around = 72, steps = 6): BufferGeometry {
  const s: Required<Section>[] = sections.map(q => ({ x: 0, y: 0, n: 3, ...q }))
  const dense: Required<Section>[] = []
  const cr = (a: number, b: number, c: number, d: number, t: number): number => 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t)
  for (let i = 0; i < s.length - 1; i++) {
    const a = s[Math.max(0, i - 1)], b = s[i], c = s[i + 1], d = s[Math.min(s.length - 1, i + 2)]
    for (let k = 0; k < steps; k++) {
      const t = k / steps
      const f = (key: keyof Section): number => cr(a[key], b[key], c[key], d[key], t)
      dense.push({ z: b.z + (c.z - b.z) * t, w: Math.max(0.1, f('w')), h: Math.max(0.1, f('h')), x: f('x'), y: f('y'), n: Math.max(1.6, f('n')) })
    }
  }
  dense.push(s[s.length - 1])
  const pos: number[] = [], idx: number[] = []
  for (const q of dense) {
    for (let k = 0; k < around; k++) {
      const a = k / around * Math.PI * 2, c = Math.cos(a), t = Math.sin(a)
      pos.push(q.x + Math.sign(c) * Math.abs(c) ** (2 / q.n) * q.w / 2, q.y + Math.sign(t) * Math.abs(t) ** (2 / q.n) * q.h / 2, q.z)
    }
  }
  for (let i = 0; i < dense.length - 1; i++) {
    for (let k = 0; k < around; k++) {
      const p = i * around + k, q = i * around + (k + 1) % around
      idx.push(p, q, p + around, p + around, q, q + around)
    }
  }
  const capAt = (i: number, flip: boolean): void => {
    const c = pos.length / 3, q = dense[i]
    pos.push(q.x, q.y, q.z)
    for (let k = 0; k < around; k++) pos.push(pos[(i * around + k) * 3], pos[(i * around + k) * 3 + 1], q.z)
    for (let k = 0; k < around; k++) { const a = c + 1 + k, b = c + 1 + (k + 1) % around; if (flip) idx.push(c, b, a); else idx.push(c, a, b) }
  }
  capAt(0, true)
  capAt(dense.length - 1, false)
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

/** one propeller blade along +X, spinning around Y */
export function blade(len: number, chord: number, sweep = 0.12): BufferGeometry {
  const N = 22, pos: number[] = [], idx: number[] = []
  for (let i = 0; i <= N; i++) {
    const t = i / N
    const c = chord * (0.42 + 0.58 * Math.sin(Math.min(1, t * 1.9 + 0.12) * Math.PI / 2)) * (1 - 0.62 * t ** 3) * (t > 0.96 ? 0.6 : 1)
    const tw = (24 - 17 * t) * Math.PI / 180, th = chord * 0.09 * (1 - 0.7 * t)
    const x = len * (0.06 + 0.94 * t), off = -sweep * chord * Math.sin(t * Math.PI) * 1.2
    for (const [u, v] of [[-0.35, 0], [0.1, 1], [0.65, 0.1], [0.1, -0.25]]) {
      const a = u * c + off, b = v * th
      pos.push(x, a * -Math.sin(tw) + b * Math.cos(tw), a * Math.cos(tw) + b * Math.sin(tw))
    }
  }
  for (let i = 0; i < N; i++) for (let k = 0; k < 4; k++) { const p = i * 4 + k, q = i * 4 + (k + 1) % 4; idx.push(p, p + 4, q, q, p + 4, q + 4) }
  const e = N * 4
  idx.push(e, e + 2, e + 1, e, e + 3, e + 2)
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  return g
}

export function irisGeometry(rOuter: number, rOpen: number, blades: number, curvature: number): BufferGeometry {
  const shape = new Shape()
  shape.absarc(0, 0, rOuter, 0, Math.PI * 2, false)
  const hole = new Path()
  const n = blades < 3 ? 64 : blades, steps = blades < 3 ? 64 : blades * 8
  for (let i = 0; i <= steps; i++) {
    const a = i / steps * Math.PI * 2
    let r = rOpen
    if (blades >= 3) {
      const seg = Math.PI * 2 / n, d = ((a % seg) + seg) % seg - seg / 2
      r = rOpen * (Math.cos(Math.PI / n) / Math.cos(d))
      r += (rOpen - r) * curvature
    }
    if (i === 0) hole.moveTo(Math.cos(a) * r, Math.sin(a) * r)
    else hole.lineTo(Math.cos(a) * r, Math.sin(a) * r)
  }
  shape.holes.push(hole)
  return new ShapeGeometry(shape, 48)
}

// --- textures (made once, shared) ---------------------------------------------

const textures = new Map<string, Texture>()
function texture(key: string, w: number, h: number, draw: (c: CanvasRenderingContext2D) => void, colour: boolean): Texture {
  let t = textures.get(key)
  if (t == null) {
    const cv = document.createElement('canvas')
    cv.width = w
    cv.height = h
    draw(cv.getContext('2d')!)
    t = new CanvasTexture(cv)
    if (colour) t.colorSpace = SRGBColorSpace
    t.wrapS = t.wrapT = RepeatWrapping
    t.anisotropy = 8
    textures.set(key, t)
  }
  return t
}

const grain = (): Texture => texture('grain', 256, 256, c => {
  const d = c.createImageData(256, 256)
  let s = 7
  for (let i = 0; i < 65536; i++) {
    s = (s * 16807) % 2147483647
    const v = 118 + (s % 20)
    d.data.set([v, v, v, 255], i * 4)
  }
  c.putImageData(d, 0, 0)
}, false)

const leather = (): Texture => texture('leather', 512, 512, c => {
  c.fillStyle = '#6a6a6a'
  c.fillRect(0, 0, 512, 512)
  let s = 11
  const rnd = (): number => { s = (s * 16807) % 2147483647; return s / 2147483647 }
  for (let i = 0; i < 2600; i++) {
    const x = rnd() * 512, y = rnd() * 512, r = 4 + rnd() * 5
    for (const [ox, oy] of [[0, 0], [512, 0], [0, 512], [-512, 0], [0, -512]]) {
      const g = c.createRadialGradient(x + ox, y + oy, 0, x + ox, y + oy, r)
      g.addColorStop(0, 'rgba(200,200,200,.75)')
      g.addColorStop(0.8, 'rgba(150,150,150,.3)')
      g.addColorStop(1, 'rgba(60,60,60,0)')
      c.fillStyle = g
      c.fillRect(x + ox - r, y + oy - r, r * 2, r * 2)
    }
  }
}, false)

const weave = (): Texture => texture('weave', 64, 64, c => {
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const on = (x + y) % 4 < 2
    const g = on ? c.createLinearGradient(x * 8, 0, x * 8 + 8, 0) : c.createLinearGradient(0, y * 8, 0, y * 8 + 8)
    g.addColorStop(0, on ? '#1a1b1d' : '#101113')
    g.addColorStop(0.5, on ? '#2c2e31' : '#1d1e20')
    g.addColorStop(1, on ? '#1a1b1d' : '#101113')
    c.fillStyle = g
    c.fillRect(x * 8, y * 8, 8, 8)
  }
}, true)

/** engraved markings around a barrel: labels spread evenly, with ticks between them */
function scaleTexture(labels: string[], colour: string, second: string | undefined, repeat: number, ticks: number): Texture {
  return texture(`scale:${labels.join('|')}:${colour}:${second}:${repeat}:${ticks}`, 4096, 128, c => {
    c.clearRect(0, 0, 4096, 128)
    c.textAlign = 'center'
    c.textBaseline = 'middle'
    const all = Array.from({ length: repeat }, () => labels).flat()
    const step = 4096 / all.length
    c.font = `600 ${second != null ? 46 : 58}px Arial, Helvetica, sans-serif`
    all.forEach((l, i) => {
      const x = (i + 0.5) * step
      c.fillStyle = colour
      c.fillText(l, x, second != null ? 40 : 56)
      for (let k = 0; k < ticks; k++) c.fillRect(x + (k / ticks) * step - 1.5, 108, 3, k === 0 ? 20 : 12)
      if (second != null) {
        c.fillStyle = second
        const v = Number(l)
        c.fillText(l === '∞' ? '∞' : isNaN(v) ? l : String(Math.round(v * 3.281 * (v < 1 ? 10 : 1)) / (v < 1 ? 10 : 1)), x, 84)
      }
    })
  }, true)
}

const printed = (text: string, colour: string, size: number, w: number, h: number): Texture => texture(`print:${text}:${colour}:${size}:${w}:${h}`, w, h, c => {
  c.fillStyle = colour
  c.font = `600 ${size}px Arial, Helvetica, sans-serif`
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  text.split('\n').forEach((l, i, a) => c.fillText(l, w / 2, h / 2 + (i - (a.length - 1) / 2) * size * 1.15))
}, true)

/** a small live-looking screen: horizon, frame lines and readouts */
const screenTexture = (): Texture => texture('screen', 512, 320, c => {
  const g = c.createLinearGradient(0, 0, 0, 320)
  g.addColorStop(0, '#5f8fc0')
  g.addColorStop(0.55, '#d8c3a2')
  g.addColorStop(0.56, '#46505a')
  g.addColorStop(1, '#20262c')
  c.fillStyle = g
  c.fillRect(0, 0, 512, 320)
  c.fillStyle = '#2b323a'
  let s = 5
  for (let x = 0; x < 512; x += 26) { s = (s * 16807) % 2147483647; const h = 20 + (s % 90); c.fillRect(x, 182 - h, 22, h + 20) }
  c.fillStyle = 'rgba(0,0,0,.55)'
  c.fillRect(0, 0, 512, 34)
  c.fillRect(0, 284, 512, 36)
  c.fillStyle = '#f2f2f2'
  c.font = '600 22px Arial'
  c.fillText('24.000   180.0°   ISO 800', 14, 25)
  c.fillText('5600K    00:12:08', 14, 310)
  c.fillStyle = '#ff4136'
  c.beginPath()
  c.arc(488, 17, 8, 0, 7)
  c.fill()
}, true)

// --- a kit: materials and placing parts --------------------------------------

export interface Place { x?: number; y?: number; z?: number; rx?: number; ry?: number; rz?: number }

export class Kit {
  readonly root = new Group()
  private mats = new Map<string, Material>()
  private clip: Plane[]
  constructor(clip: Plane[] = []) { this.clip = clip }

  private mat<T extends Material>(key: string, make: () => T): T {
    let m = this.mats.get(key)
    if (m == null) {
      m = make()
      m.clippingPlanes = this.clip
      if (this.clip.length > 0 && !m.transparent) m.side = DoubleSide
      this.mats.set(key, m)
    }
    return m as T
  }

  /** moulded plastic or painted magnesium with a fine texture */
  plastic(color: string, rough = 0.62, bump = 0.5): Material {
    return this.mat(`p${color}${rough}${bump}`, () => {
      const t = grain().clone()
      t.repeat.set(3, 3)
      return new MeshStandardMaterial({ color, roughness: rough, metalness: 0.02, bumpMap: t, bumpScale: bump })
    })
  }
  paint(color: string, rough = 0.32): Material { return this.mat(`c${color}${rough}`, () => new MeshPhysicalMaterial({ color, roughness: rough + 0.15, metalness: 0, clearcoat: 0.6, clearcoatRoughness: rough })) }
  /** anodised or bare metal */
  metal(color: string, rough = 0.34): Material { return this.mat(`m${color}${rough}`, () => new MeshStandardMaterial({ color, roughness: rough, metalness: 0.92 })) }
  rubber(color = '#121214'): Material { return this.mat(`r${color}`, () => new MeshStandardMaterial({ color, roughness: 0.86, metalness: 0 })) }
  leather(color = '#151516'): Material { return this.mat(`l${color}`, () => new MeshStandardMaterial({ color, roughness: 0.78, metalness: 0, bumpMap: leather(), bumpScale: 1.6 })) }
  carbon(): Material { return this.mat('carbon', () => { const t = weave().clone(); t.repeat.set(12, 6); return new MeshPhysicalMaterial({ map: t, roughness: 0.45, metalness: 0.2, clearcoat: 0.8, clearcoatRoughness: 0.18 }) }) }
  /** black tinted window over a sensor or screen */
  gloss(color = '#050506'): Material { return this.mat(`g${color}`, () => new MeshPhysicalMaterial({ color, roughness: 0.06, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.03 })) }
  glow(color: string, k = 1): Material { return this.mat(`e${color}${k}`, () => new MeshStandardMaterial({ color, emissive: new Color(color), emissiveIntensity: k, roughness: 0.4 })) }
  matte(color = '#040405'): Material { return this.mat(`k${color}`, () => new MeshStandardMaterial({ color, roughness: 1, metalness: 0, side: DoubleSide })) }
  /** a coated lens surface: almost clear, with a coloured mirror sheen */
  glass(coat: string, strength = 1): Material {
    return this.mat(`x${coat}${strength}`, () => new MeshPhysicalMaterial({
      // only the reflection is drawn, added over what lies behind the glass
      color: '#000000', roughness: 0.02, metalness: 0, transparent: true, blending: AdditiveBlending, specularIntensity: 1, specularColor: new Color(coat).lerp(new Color('#ffffff'), 0.12),
      ior: 2, envMapIntensity: 2.2 * strength, depthWrite: false, side: FrontSide,
    }))
  }

  add(g: BufferGeometry, m: Material, p: Place = {}, parent: Object3D = this.root): Mesh {
    const o = new Mesh(g, m)
    o.position.set(p.x ?? 0, p.y ?? 0, p.z ?? 0)
    o.rotation.set(p.rx ?? 0, p.ry ?? 0, p.rz ?? 0)
    o.castShadow = o.receiveShadow = !(m.transparent)
    parent.add(o)
    return o
  }
  group(p: Place = {}, parent: Object3D = this.root): Group {
    const g = new Group()
    g.position.set(p.x ?? 0, p.y ?? 0, p.z ?? 0)
    g.rotation.set(p.rx ?? 0, p.ry ?? 0, p.rz ?? 0)
    parent.add(g)
    return g
  }
  box(w: number, h: number, d: number, r: number, m: Material, p: Place = {}, parent?: Object3D): Mesh {
    return this.add(new RoundedBoxGeometry(w, h, d, 5, Math.min(r, w / 2.01, h / 2.01, d / 2.01)), m, p, parent)
  }
  /** a turned part along the parent's Z */
  turn(profile: P2[], m: Material, p: Place = {}, parent?: Object3D, bevel = 0.5): Mesh { return this.add(turned(profile, bevel), m, p, parent) }
  /** a disc or knob with softened edges, standing on z0 */
  knob(r: number, h: number, m: Material, p: Place = {}, parent?: Object3D, bevel = 0.6): Mesh { return this.turn([[0, r], [h, r], [h, 0.01]], m, p, parent, bevel) }
  /** a ribbed dial standing along Z */
  dial(r: number, h: number, n: number, m: Material, top: Material, p: Place = {}, parent?: Object3D): Group {
    const g = this.group(p, parent)
    this.add(ribbed(0, h, r, n, 0.45), m, {}, g)
    this.turn([[h - 0.2, r - 0.2], [h + 0.4, r - 1.4], [h + 0.4, 0.01]], top, {}, g)
    return g
  }
  /** a rod between two points */
  rod(a: [number, number, number], b: [number, number, number], r0: number, r1: number, m: Material, parent?: Object3D): Mesh {
    const A = new Vector3(...a), B = new Vector3(...b), L = A.distanceTo(B)
    const o = this.turn([[0, 0.01], [0, r0], [L, r1], [L, 0.01]], m, {}, parent, Math.min(r0, r1) * 0.5)
    o.position.copy(A)
    o.quaternion.copy(new Quaternion().setFromUnitVectors(new Vector3(0, 0, 1), B.sub(A).normalize()))
    return o
  }
  /** engraved scale around a barrel of radius r between z0 and z1 */
  scale(z0: number, z1: number, r: number, labels: string[], colour = '#f1f1ee', second?: string, repeat = 2, ticks = 4, parent?: Object3D): Mesh {
    const t = scaleTexture(labels, colour, second, repeat, ticks)
    const m = this.mat(`s${labels.join()}${colour}${second}${repeat}${ticks}`, () => new MeshStandardMaterial({ map: t, transparent: true, roughness: 0.5, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }))
    return this.add(strip([[z0, r + 0.06], [z1, r + 0.06]], 96, false), m, {}, parent)
  }
  /** flat print on a face looking along +Z */
  print(text: string, colour: string, w: number, h: number, size: number, p: Place = {}, parent?: Object3D): Mesh {
    const t = printed(text, colour, size * 8, Math.round(w * 8), Math.round(h * 8))
    const m = this.mat(`t${text}${colour}${w}`, () => new MeshStandardMaterial({ map: t, transparent: true, roughness: 0.5, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }))
    return this.add(new PlaneGeometry(w, h), m, p, parent)
  }
  screen(w: number, h: number, p: Place = {}, parent?: Object3D): void {
    const g = this.group(p, parent)
    this.box(w + 5, h + 5, 1.6, 1.4, this.gloss(), {}, g)
    const m = this.mat('screen', () => new MeshBasicMaterial({ map: screenTexture(), toneMapped: true, color: '#b9b9b9' }))
    this.add(new PlaneGeometry(w, h), m, { z: 0.95 }, g)
  }
  /** a socket-head screw facing +Z */
  screw(p: Place, r = 1.5, parent?: Object3D): void {
    const g = this.group(p, parent)
    this.knob(r, 0.5, this.metal('#6d6f73', 0.4), {}, g, 0.2)
    this.add(cap(r * 0.5, 0.01, 0.52, 6), this.matte(), {}, g)
  }
}

/** a complete lens front seen from outside: black baffle, stacked coated glass, iris behind it */
export function glassStack(k: Kit, r: number, zFront: number, depth: number, coat: string, sag: number, iris: { blades: number; curve: number; open: number }, parent?: Object3D, squeeze = 1): void {
  const g = k.group({}, parent)
  k.turn([[zFront - depth, r * 0.5], [zFront - depth * 0.5, r * 0.72], [zFront - sag * 0.3, r]], k.matte(), {}, g, 0)
  k.add(irisGeometry(r * 0.62, r * 0.46 * Math.max(0.1, iris.open), iris.blades, iris.curve), k.metal('#2b2c30', 0.4), { z: zFront - depth * 0.78 }, g)
  k.add(cap(r * 0.6, 0.02, zFront - depth * 0.97), k.gloss('#020205'), {}, g)
  const o = k.group({}, g)
  o.scale.set(1 / Math.sqrt(squeeze), 1, 1)
  k.add(cap(r * 0.52, r * 0.16, zFront - depth * 0.7), k.glass('#ffb27a', 0.7), {}, g)
  k.add(cap(r * 0.7, r * 0.1, zFront - depth * 0.42), k.glass(coat, 0.8), {}, g)
  k.add(cap(r, sag, zFront - sag * 0.7), k.glass(coat, 1), {}, o)
}
