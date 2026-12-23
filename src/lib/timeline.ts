// Keyframe model. Every animatable parameter is a track of keyframes; each
// keyframe's interpolation mode governs the segment that starts at it.

export type Interp = 'smooth' | 'linear' | 'ease' | 'easeIn' | 'easeOut' | 'hold'

export interface Keyframe {
  id: string
  t: number // seconds
  v: number
  interp: Interp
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
    m[a] = crTangent(a)
    m[b] = crTangent(b)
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
    case 'smooth':
    default: {
      const p = prepare(keys, angle)
      const off = v0 - p.u[i] // keep the same 360° branch as the key value
      return hermite(p.u[i], p.u[i + 1], p.m[i], p.m[i + 1], u, dt) + off
    }
  }
}

/**
 * Simulation clock for a speed multiplier: the integral of the speed track
 * from 0 to t. A plain t × speed would teleport everything whenever the
 * keyframed speed changes; integrating keeps motion continuous through ramps.
 */
export function integratedTime(tracks: Tracks, id: string, t: number, base: number): number {
  const keys = tracks[id]
  if (keys == null || keys.length === 0) return t * base
  const n = Math.min(600, Math.max(16, Math.ceil(Math.abs(t) * 30)))
  const h = t / n
  let acc = 0, prev = evaluateTrack(keys, 0) ?? base
  for (let i = 1; i <= n; i++) {
    const cur = evaluateTrack(keys, i * h) ?? base
    acc += (prev + cur) * 0.5 * h
    prev = cur
  }
  return acc
}

export function evaluateAll(tracks: Tracks, t: number, base: ParamValues): ParamValues {
  const out: ParamValues = { ...base }
  for (const [id, keys] of Object.entries(tracks)) {
    const v = evaluateTrack(keys, t, PARAM_MAP[id]?.angle === true)
    if (v != null) out[id] = v
  }
  return out
}

export function sortKeys(keys: Keyframe[]): Keyframe[] {
  return [...keys].sort((a, b) => a.t - b.t)
}

export function upsertKey(keys: Keyframe[] | undefined, t: number, v: number, interp: Interp = 'smooth', eps = 1 / 120): Keyframe[] {
  const list = [...(keys ?? [])]
  const existing = list.findIndex(k => Math.abs(k.t - t) < eps)
  if (existing >= 0) list[existing] = { ...list[existing], v }
  else list.push({ id: newKeyId(), t, v, interp })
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
