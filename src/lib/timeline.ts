// Keyframe model. Every animatable parameter is a track of keyframes; each
// keyframe's interpolation mode governs the segment that starts at it.

export type Interp = 'smooth' | 'linear' | 'ease' | 'easeIn' | 'easeOut' | 'hold' | 'bezier'

/** a curve handle: how far it reaches into its segment (0-1 of the time to the next/previous key), and its value above or below the key */
export type Handle = [reach: number, dv: number]

export interface Keyframe {
  id: string
  t: number // seconds
  v: number
  interp: Interp
  /** handles towards the previous and the next key; used where that segment is 'bezier' */
  hi?: Handle
  ho?: Handle
  /** the two handles turn separately (a corner) instead of in one line */
  corner?: boolean
}

export type ParamGroup = 'Camera Path' | 'Target' | 'Lens' | 'Exposure' | 'Environment' | 'Motion'

export interface ParamDef {
  id: string
  label: string
  group: ParamGroup
  unit: string
  min: number
  max: number
  step: number
  angle?: boolean // unwrap across ±180
  color: string
}

export const PARAMS: ParamDef[] = [
  { id: 'lon', label: 'Longitude', group: 'Camera Path', unit: '°', min: -180, max: 180, step: 0.00001, color: '#ff6b6b' },
  { id: 'lat', label: 'Latitude', group: 'Camera Path', unit: '°', min: -90, max: 90, step: 0.00001, color: '#ffa94d' },
  { id: 'alt', label: 'Altitude', group: 'Camera Path', unit: 'm', min: -500, max: 20000, step: 0.1, color: '#ffd43b' },
  { id: 'heading', label: 'Heading', group: 'Camera Path', unit: '°', min: -360, max: 360, step: 0.1, angle: true, color: '#69db7c' },
  { id: 'pitch', label: 'Tilt', group: 'Camera Path', unit: '°', min: -90, max: 90, step: 0.1, color: '#38d9a9' },
  { id: 'roll', label: 'Roll', group: 'Camera Path', unit: '°', min: -180, max: 180, step: 0.1, angle: true, color: '#3bc9db' },
  { id: 'tLon', label: 'Target Lon', group: 'Target', unit: '°', min: -180, max: 180, step: 0.00001, color: '#e599f7' },
  { id: 'tLat', label: 'Target Lat', group: 'Target', unit: '°', min: -90, max: 90, step: 0.00001, color: '#da77f2' },
  { id: 'tAlt', label: 'Target Alt', group: 'Target', unit: 'm', min: -500, max: 10000, step: 0.1, color: '#cc5de8' },
  { id: 'focal', label: 'Focal Length', group: 'Lens', unit: 'mm', min: 1, max: 1200, step: 0.1, color: '#74c0fc' },
  { id: 'tstop', label: 'T-Stop', group: 'Lens', unit: 'T', min: 0.7, max: 32, step: 0.1, color: '#4dabf7' },
  { id: 'lensTilt', label: 'Lens Tilt', group: 'Lens', unit: '°', min: -12, max: 12, step: 0.05, color: '#1c7ed6' },
  { id: 'lensShift', label: 'Lens Shift', group: 'Lens', unit: 'mm', min: -15, max: 15, step: 0.1, color: '#1971c2' },
  { id: 'tsRotate', label: 'Tilt-Shift Rotation', group: 'Lens', unit: '°', min: -180, max: 180, step: 1, angle: true, color: '#1864ab' },
  { id: 'focus', label: 'Focus Distance', group: 'Lens', unit: 'm', min: 0.1, max: 100000, step: 0.1, color: '#339af0' },
  { id: 'evComp', label: 'Exposure Comp', group: 'Exposure', unit: 'EV', min: -5, max: 5, step: 0.1, color: '#fcc419' },
  { id: 'iso', label: 'ISO', group: 'Exposure', unit: '', min: 50, max: 25600, step: 1, color: '#fab005' },
  { id: 'nd', label: 'ND Filter', group: 'Exposure', unit: 'stops', min: 0, max: 10, step: 0.1, color: '#f59f00' },
  { id: 'kelvin', label: 'White Balance', group: 'Exposure', unit: 'K', min: 2000, max: 12000, step: 10, color: '#ff922b' },
  { id: 'timeOfDay', label: 'Time of Day', group: 'Environment', unit: 'h', min: 0, max: 24, step: 0.01, color: '#ffe066' },
  { id: 'coverage', label: 'Cloud Coverage', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#dee2e6' },
  { id: 'haze', label: 'Haze', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#ced4da' },
  { id: 'fog', label: 'Ground Fog', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#adb5bd' },
  { id: 'rain', label: 'Rain', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#91a7ff' },
  { id: 'snowCover', label: 'Snow Cover', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#f8f9fa' },
  { id: 'snow', label: 'Snowfall', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#edf2ff' },
  { id: 'snowVis', label: 'Snow visibility', group: 'Environment', unit: '×', min: 0.25, max: 6, step: 0.01, color: '#dbe4ff' },
  { id: 'snowFlakes', label: 'Snow flakes', group: 'Environment', unit: '×', min: 0, max: 3, step: 0.01, color: '#e7f5ff' },
  { id: 'lightning', label: 'Lightning', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#b197fc' },
  { id: 'wind', label: 'Wind', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#99e9f2' },
  { id: 'birds', label: 'Birds', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#ffd8a8' },
  { id: 'cars', label: 'Road Traffic', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#ffa8a8' },
  { id: 'transit', label: 'Transit', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#96f2d7' },
  { id: 'freight', label: 'Freight Trains', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#e6b98a' },
  { id: 'aircraft', label: 'Air Traffic', group: 'Environment', unit: '', min: 0, max: 1, step: 0.01, color: '#d0bfff' },
  { id: 'groundSpeed', label: 'Road & Rail Speed', group: 'Environment', unit: '×', min: 0.1, max: 120, step: 0.1, color: '#ffc9c9' },
  { id: 'airSpeed', label: 'Birds & Aircraft Speed', group: 'Environment', unit: '×', min: 0.1, max: 120, step: 0.1, color: '#e5dbff' },
  { id: 'bounce', label: 'Bounce Light', group: 'Environment', unit: '×', min: 0, max: 2, step: 0.01, color: '#ffd8a8' },
  { id: 'waveHeight', label: 'Wave Height', group: 'Environment', unit: '×', min: 0, max: 3, step: 0.01, color: '#74c0fc' },
  { id: 'waveDir', label: 'Wave Direction', group: 'Environment', unit: '°', min: 0, max: 360, step: 1, angle: true, color: '#4dabf7' },
  { id: 'waterReflect', label: 'Water Reflectivity', group: 'Environment', unit: '×', min: 0, max: 2, step: 0.01, color: '#99e9f2' },
  { id: 'glassReflect', label: 'Building Reflectivity', group: 'Environment', unit: '×', min: 0, max: 2, step: 0.01, color: '#a5d8ff' },
  { id: 'glassGlint', label: 'Building Sun Glints', group: 'Environment', unit: '×', min: 0, max: 2, step: 0.01, color: '#ffe8a3' },
  { id: 'glassMirror', label: 'Reflection Brightness', group: 'Environment', unit: '×', min: 0, max: 2, step: 0.01, color: '#bac8ff' },
  { id: 'glassFar', label: 'Distant Glass Sheen', group: 'Environment', unit: '×', min: 0, max: 2, step: 0.01, color: '#b2f2ff' },
  { id: 'waveSpeed', label: 'Wave Speed', group: 'Environment', unit: '×', min: 0, max: 10, step: 0.01, color: '#a5d8ff' },
  { id: 'cloudSpeed', label: 'Cloud Drift Speed', group: 'Environment', unit: '×', min: 0, max: 120, step: 0.1, color: '#c5f6fa' },
  { id: 'shake', label: 'Shake Strength', group: 'Motion', unit: '', min: 0, max: 3, step: 0.01, color: '#ff8787' },
]

export const PARAM_MAP = Object.fromEntries(PARAMS.map(p => [p.id, p])) as Record<string, ParamDef>
/** where the camera is may be beyond its sliders */
const CAMERA = new Set<ParamGroup | undefined>(['Camera Path', 'Target'])

export type Tracks = Record<string, Keyframe[]>
export type ParamValues = Record<string, number>

let idCounter = 0
export const newKeyId = (): string => `k${Date.now().toString(36)}${(idCounter++).toString(36)}`

const easeInOut = (x: number): number => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)
const easeIn = (x: number): number => x * x * x
const easeOut = (x: number): number => 1 - Math.pow(1 - x, 3)

function unwrapNear(v: number, ref: number): number {
  while (v - ref > 180) v -= 360
  while (v - ref < -180) v += 360
  return v
}

// Centripetal-ish Catmull-Rom with non-uniform time spacing. Tangents use
// the neighbouring keys so motion is C1-continuous through keys.
function hermite(p0: number, p1: number, m0: number, m1: number, s: number, dt: number): number {
  const s2 = s * s, s3 = s2 * s
  return (2 * s3 - 3 * s2 + 1) * p0 + (s3 - 2 * s2 + s) * m0 * dt + (-2 * s3 + 3 * s2) * p1 + (s3 - s2) * m1 * dt
}

// Slopes for 'smooth' keys. Each run of consecutive smooth segments is a
// clamped cubic spline that is C2 (continuous acceleration) through every
// interior key, so a move flows through keys instead of changing curvature
// abruptly at each one. Run ends ease to rest at the first/last key of the
// track and otherwise take the Catmull-Rom tangent so they join neighbouring
// non-smooth segments with C1 continuity. Cached per (immutable) key array.
interface Prepared { u: number[]; m: number[] }
const prepCache = new WeakMap<Keyframe[], { angle: boolean; p: Prepared }>()

function prepare(keys: Keyframe[], angle: boolean): Prepared {
  const hit = prepCache.get(keys)
  if (hit != null && hit.angle === angle) return hit.p
  const n = keys.length
  const u: number[] = new Array(n)
  u[0] = keys[0].v
  for (let i = 1; i < n; i++) u[i] = angle ? unwrapNear(keys[i].v, u[i - 1]) : keys[i].v
  const t = keys.map(k => k.t)
  const m: number[] = new Array(n).fill(0)
  const crTangent = (i: number): number => (i <= 0 || i >= n - 1 ? 0 : (u[i + 1] - u[i - 1]) / Math.max(1e-9, t[i + 1] - t[i - 1]))
  let a = 0
  while (a < n - 1) {
    if (keys[a].interp !== 'smooth') { a++; continue }
    let b = a
    while (b < n - 1 && keys[b].interp === 'smooth') b++
    // run of smooth segments covers keys a..b
    m[a] = a > 0 && keys[a - 1].interp === 'bezier' && keys[a].corner !== true ? handleSlope(keys, a, 'hi') : crTangent(a)
    m[b] = b < n - 1 && keys[b].interp === 'bezier' && keys[b].corner !== true ? handleSlope(keys, b, 'ho') : crTangent(b)
    const cnt = b - a - 1 // interior unknowns
    if (cnt > 0) {
      // tridiagonal: m[i-1]/h0 + 2 m[i](1/h0+1/h1) + m[i+1]/h1 = 3(dy0/h0² + dy1/h1²)
      const lo: number[] = [], di: number[] = [], up: number[] = [], rhs: number[] = []
      for (let i = a + 1; i < b; i++) {
        const h0 = Math.max(1e-9, t[i] - t[i - 1]), h1 = Math.max(1e-9, t[i + 1] - t[i])
        lo.push(1 / h0); di.push(2 * (1 / h0 + 1 / h1)); up.push(1 / h1)
        let r = 3 * ((u[i] - u[i - 1]) / (h0 * h0) + (u[i + 1] - u[i]) / (h1 * h1))
        if (i === a + 1) r -= m[a] / h0
        if (i === b - 1) r -= m[b] / h1
        rhs.push(r)
      }
      // Thomas algorithm
      for (let k = 1; k < cnt; k++) {
        const w = lo[k] / di[k - 1]
        di[k] -= w * up[k - 1]
        rhs[k] -= w * rhs[k - 1]
      }
      const x: number[] = new Array(cnt)
      x[cnt - 1] = rhs[cnt - 1] / di[cnt - 1]
      for (let k = cnt - 2; k >= 0; k--) x[k] = (rhs[k] - up[k] * x[k + 1]) / di[k]
      for (let k = 0; k < cnt; k++) m[a + 1 + k] = x[k]
    }
    a = b
  }
  const p = { u, m }
  prepCache.set(keys, { angle, p })
  return p
}

// ---- curve handles ('bezier' segments) ----------------------------------

const FLAT: Handle = [1 / 3, 0]

/** value per second at key i, as its handle on that side sets it */
function handleSlope(keys: Keyframe[], i: number, side: 'hi' | 'ho'): number {
  const [reach, dv] = keys[i][side] ?? FLAT
  const dt = side === 'ho' ? keys[i + 1].t - keys[i].t : keys[i].t - keys[i - 1].t
  return (side === 'ho' ? 1 : -1) * dv / Math.max(1e-6, Math.max(0.01, reach) * dt)
}

/** where along the curve (0-1) the segment is at time u (0-1); time never runs backwards since both reaches are 0-1 */
function bezierAt(u: number, a: number, b: number): number {
  let lo = 0, hi = 1, s = u
  for (let i = 0; i < 40; i++) {
    const r = 1 - s, x = 3 * r * r * s * a + 3 * r * s * s * (1 - b) + s * s * s - u
    if (Math.abs(x) < 1e-10) break
    if (x > 0) hi = s; else lo = s
    const d = 3 * r * r * a + 6 * r * s * (1 - b - a) + 3 * s * s * b
    const next = d > 1e-9 ? s - x / d : -1
    s = next > lo && next < hi ? next : (lo + hi) / 2
  }
  return s
}

/** the handles that draw segment i (key i to i + 1) as it is now, whatever its interpolation */
export function segmentHandles(keys: Keyframe[], i: number, angle = false): { ho: Handle; hi: Handle } {
  const k0 = keys[i], k1 = keys[i + 1], d = (angle ? unwrapNear(k1.v, k0.v) : k1.v) - k0.v
  switch (k0.interp) {
    case 'bezier': return { ho: k0.ho ?? FLAT, hi: k1.hi ?? FLAT }
    case 'hold': return { ho: FLAT, hi: FLAT }
    case 'linear': return { ho: [1 / 3, d / 3], hi: [1 / 3, -d / 3] }
    case 'ease': return { ho: [0.65, 0], hi: [0.65, 0] }
    case 'easeIn': return { ho: [1 / 3, 0], hi: [1 / 3, -d] }
    case 'easeOut': return { ho: [1 / 3, d], hi: [1 / 3, 0] }
    default: {
      const { m } = prepare(keys, angle), h = (k1.t - k0.t) / 3
      return { ho: [1 / 3, m[i] * h], hi: [1 / 3, -m[i + 1] * h] }
    }
  }
}

/** the same track with segment i drawn by handles; its shape stays */
function withHandles(keys: Keyframe[], i: number, angle: boolean): Keyframe[] {
  if (i < 0 || i >= keys.length - 1 || keys[i].interp === 'bezier') return keys
  const { ho, hi } = segmentHandles(keys, i, angle)
  return keys.map((k, n) => (n === i ? { ...k, interp: 'bezier', ho } : n === i + 1 ? { ...k, hi } : k))
}

/** the segments that start at these keys get handles that keep their shape */
export function toHandles(keys: Keyframe[], ids: Set<string>, angle = false): Keyframe[] {
  let out = keys
  keys.forEach((k, i) => {
    if (!ids.has(k.id)) return
    out = i < keys.length - 1 ? withHandles(out, i, angle) : out.map((q, n) => (n === i ? { ...q, interp: 'bezier' } : q))
  })
  return out
}

/** moves one handle of a key. The other side follows in line, unless `corner` (or the key already is one). */
export function dragHandle(keys: Keyframe[], id: string, side: 'hi' | 'ho', to: Handle, angle = false, corner = false): Keyframe[] {
  const i = keys.findIndex(k => k.id === id), seg = side === 'ho' ? i : i - 1, across = side === 'ho' ? i - 1 : i
  if (i < 0 || seg < 0 || seg >= keys.length - 1) return keys
  let out = withHandles(keys, seg, angle)
  const split = corner || keys[i].corner === true
  // a smooth neighbour follows the handle by itself, but a corner must hold it where it is
  if (split && keys[across]?.interp === 'smooth') out = withHandles(out, across, angle)
  out = out.map((k, n) => (n === i ? { ...k, [side]: [Math.max(0.01, Math.min(1, to[0])), to[1]] as Handle, ...(split ? { corner: true } : {}) } : k))
  return split ? out : alignHandles(out, i, side)
}

/** turns the other handle of key i in line with this one, keeping its reach */
function alignHandles(keys: Keyframe[], i: number, side: 'hi' | 'ho'): Keyframe[] {
  const across = side === 'ho' ? i - 1 : i, other = side === 'ho' ? 'hi' : 'ho'
  if (across < 0 || across >= keys.length - 1 || keys[across].interp !== 'bezier') return keys
  const reach = keys[i][other]?.[0] ?? FLAT[0], dt = keys[across + 1].t - keys[across].t
  const dv = (other === 'ho' ? 1 : -1) * handleSlope(keys, i, side) * reach * dt
  return keys.map((k, n) => (n === i ? { ...k, [other]: [reach, dv] as Handle } : k))
}

/** a corner becomes one line again, along the handle on this side */
export function joinHandles(keys: Keyframe[], id: string, side: 'hi' | 'ho'): Keyframe[] {
  const i = keys.findIndex(k => k.id === id)
  if (i < 0 || keys[i].corner !== true) return keys
  return alignHandles(keys.map((k, n) => (n === i ? { ...k, corner: false } : k)), i, side)
}

/** adds a key; inside a segment with handles the curve keeps its shape on both sides of it */
export function placeKey(keys: Keyframe[], key: Keyframe, angle: boolean): Keyframe[] {
  const i = keys.findIndex((k, n) => k.t < key.t && n < keys.length - 1 && keys[n + 1].t > key.t)
  if (i < 0 || keys[i].interp !== 'bezier') return sortKeys([...keys, key])
  const k0 = keys[i], k1 = keys[i + 1], { ho, hi } = segmentHandles(keys, i, angle), v1 = angle ? unwrapNear(k1.v, k0.v) : k1.v
  const u = (key.t - k0.t) / (k1.t - k0.t), s = bezierAt(u, ho[0], hi[0])
  const mix = (a: Handle, b: Handle): Handle => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s]
  const p0: Handle = [0, k0.v], p1: Handle = [ho[0], k0.v + ho[1]], p2: Handle = [1 - hi[0], v1 + hi[1]], p3: Handle = [1, v1]
  const a = mix(p0, p1), b = mix(p1, p2), c = mix(p2, p3), d = mix(a, b), e = mix(b, c), at = mix(d, e)
  const mid: Keyframe = key.interp === 'smooth' ? { ...key, interp: 'bezier', hi: [(u - d[0]) / u, d[1] - at[1]], ho: [(e[0] - u) / (1 - u), e[1] - at[1]] } : { ...key, hi: key.hi ?? [(u - d[0]) / u, d[1] - at[1]] }
  return sortKeys([...keys.map((k, n): Keyframe => (n === i ? { ...k, ho: [a[0] / u, a[1] - k0.v] } : n === i + 1 ? { ...k, hi: [(1 - c[0]) / (1 - u), c[1] - v1] } : k)), mid])
}

export function evaluateTrack(keys: Keyframe[] | undefined, t: number, angle = false): number | undefined {
  if (keys == null || keys.length === 0) return undefined
  if (keys.length === 1 || t <= keys[0].t) return keys[0].v
  const last = keys[keys.length - 1]
  if (t >= last.t) return last.v
  // binary search for the segment
  let lo = 0, hi = keys.length - 1
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (keys[mid].t <= t) lo = mid; else hi = mid }
  const i = lo
  const k0 = keys[i], k1 = keys[i + 1]
  const dt = k1.t - k0.t
  const u = dt > 0 ? (t - k0.t) / dt : 1
  const v0 = k0.v
  const v1 = angle ? unwrapNear(k1.v, v0) : k1.v
  switch (k0.interp) {
    case 'hold': return v0
    case 'linear': return v0 + (v1 - v0) * u
    case 'ease': return v0 + (v1 - v0) * easeInOut(u)
    case 'easeIn': return v0 + (v1 - v0) * easeIn(u)
    case 'easeOut': return v0 + (v1 - v0) * easeOut(u)
    case 'bezier': {
      const a = k0.ho ?? FLAT, b = k1.hi ?? FLAT, s = bezierAt(u, a[0], b[0]), r = 1 - s
      return r * r * r * v0 + 3 * r * r * s * (v0 + a[1]) + 3 * r * s * s * (v1 + b[1]) + s * s * s * v1
    }
    case 'smooth':
    default: {
      const p = prepare(keys, angle)
      const off = v0 - p.u[i] // keep the same 360° branch as the key value
      return hermite(p.u[i], p.u[i + 1], p.m[i], p.m[i + 1], u, dt) + off
    }
  }
}

/**
 * How far something has come by time t when its speed follows keyframes (traffic, clouds, waves): the speed's integral
 * from 0 to t. A plain t × speed would make it race, or run backwards, while the speed changes.
 * It is summed up once over cells that stay where they are, so from one frame to the next it goes on exactly as fast
 * as the speed says. (Sums over steps that depended on t shifted a little every frame, and the cars shivered.)
 */
export class Odometer {
  private readonly usual: ParamValues
  private readonly speed: (...v: number[]) => number
  private readonly ids: string[]
  private keys: (Keyframe[] | null)[] = []
  private fixed: number[] = []
  /** a stretch between two keys: n cells of equal length, the first at sums[at] */
  private parts: { from: number; to: number; n: number; at: number }[] = []
  private sums: number[] = []

  /** `usual`: the settings the speed depends on and what they are when a project has none; `speed` gets them in this order */
  constructor(usual: ParamValues, speed: (...v: number[]) => number) { this.usual = usual; this.speed = speed; this.ids = Object.keys(usual) }

  at(tracks: Tracks, base: ParamValues, t: number): number {
    const keys = this.ids.map(id => (tracks[id]?.length > 0 ? tracks[id] : null))
    const fixed = this.ids.map((id, i) => (keys[i] == null ? base[id] ?? this.usual[id] : 0))
    if (keys.every(k => k == null)) return t * this.speed(...fixed)
    if (keys.length !== this.keys.length || keys.some((k, i) => k !== this.keys[i] || fixed[i] !== this.fixed[i])) this.sum(keys, fixed)
    return this.to(t) - this.to(0)
  }

  private now(t: number): number {
    return this.speed(...this.keys.map((k, i) => (k == null ? this.fixed[i] : inRange(this.ids[i], evaluateTrack(k, t)!))))
  }

  /** over a short stretch, by three points of Gauss (exact for the curves between keys) */
  private over(a: number, b: number): number {
    const m = (a + b) / 2, h = (b - a) / 2, d = h * Math.sqrt(0.6)
    return h * (5 * this.now(m - d) + 8 * this.now(m) + 5 * this.now(m + d)) / 9
  }

  private sum(keys: (Keyframe[] | null)[], fixed: number[]): void {
    this.keys = keys; this.fixed = fixed; this.parts = []; this.sums = [0]
    const times = [...new Set(keys.flatMap(k => k?.map(q => q.t) ?? []))].sort((a, b) => a - b)
    for (let i = 0; i + 1 < times.length; i++) {
      const from = times[i], to = times[i + 1], n = Math.min(256, 2 * Math.ceil((to - from) * 5)), at = this.sums.length - 1
      this.parts.push({ from, to, n, at })
      for (let k = 0; k < n; k++) this.sums.push(this.sums[at + k] + this.over(from + (to - from) * k / n, from + (to - from) * (k + 1) / n))
    }
    if (times.length === 1) this.parts.push({ from: times[0], to: times[0], n: 0, at: 0 })
  }

  /** from the first key to t (below zero before it) */
  private to(t: number): number {
    const { parts, sums } = this, first = parts[0], last = parts[parts.length - 1]
    if (t <= first.from) return (t - first.from) * this.now(first.from)
    if (t >= last.to) return sums[sums.length - 1] + (t - last.to) * this.now(last.to)
    const p = parts.find(q => t < q.to)!, len = (p.to - p.from) / p.n
    const k = Math.min(p.n - 1, Math.floor((t - p.from) / len))
    return sums[p.at + k] + this.over(p.from + (p.to - p.from) * k / p.n, t)
  }
}

const clocks = new Map<string, Odometer>()
/** The clock of something that runs `id` times as fast as real time (`base`: that speed when it has no keyframes). */
export function integratedTime(tracks: Tracks, id: string, t: number, base: number): number {
  let c = clocks.get(id)
  if (c == null) { c = new Odometer({ [id]: 1 }, s => s); clocks.set(id, c) }
  return c.at(tracks, { [id]: base }, t)
}

/** The most a setting has in the whole shot. */
export const peak = (tracks: Tracks, id: string, now: number): number => (tracks[id]?.length > 0 ? Math.max(...tracks[id].map(k => inRange(id, k.v))) : now)

/** A value kept within its setting's range. Not angles, which turn on, nor the time of day: a night runs past midnight. */
export function inRange(id: string, v: number): number {
  const d = PARAM_MAP[id]
  return d == null || d.angle === true || id === 'timeOfDay' ? v : Math.min(d.max, Math.max(d.min, v))
}

export function evaluateAll(tracks: Tracks, t: number, base: ParamValues): ParamValues {
  const out: ParamValues = { ...base }
  for (const [id, keys] of Object.entries(tracks)) {
    const v = evaluateTrack(keys, t, PARAM_MAP[id]?.angle === true)
    // (a curve with handles can swing past its keys: a focal length below zero has no picture)
    if (v != null) out[id] = CAMERA.has(PARAM_MAP[id]?.group) ? v : inRange(id, v)
  }
  return out
}

export function sortKeys(keys: Keyframe[]): Keyframe[] {
  return [...keys].sort((a, b) => a.t - b.t)
}

export function upsertKey(keys: Keyframe[] | undefined, t: number, v: number, interp: Interp = 'smooth', eps = 1 / 120, angle = false): Keyframe[] {
  const list = [...(keys ?? [])]
  const existing = list.findIndex(k => Math.abs(k.t - t) < eps)
  if (existing >= 0) list[existing] = { ...list[existing], v }
  else return placeKey(list, { id: newKeyId(), t, v, interp }, angle)
  return sortKeys(list)
}

export function formatTimecode(t: number, fps: number): string {
  const f = Math.round(fps)
  const total = Math.round(t * fps)
  const fr = total % f
  const s = Math.floor(total / f)
  const pad = (n: number): string => n.toString().padStart(2, '0')
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(fr)}`
}

/** The keys of these tracks gathered by moment, in time: those closer than `eps` (s) count as one. Each as "param:id". */
export function moments(tracks: Tracks, params: string[], eps: number): { t: number; refs: string[] }[] {
  const all = params.flatMap(p => (tracks[p] ?? []).map(k => ({ t: k.t, ref: `${p}:${k.id}` }))).sort((a, b) => a.t - b.t)
  const out: { t: number; refs: string[] }[] = []
  for (const k of all) {
    const last = out[out.length - 1]
    if (last != null && k.t - last.t < eps) last.refs.push(k.ref)
    else out.push({ t: k.t, refs: [k.ref] })
  }
  return out
}
