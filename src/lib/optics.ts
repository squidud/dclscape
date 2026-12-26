// Physically-based optics helpers computed on the CPU whenever the lens
// changes:
//
//  - Diffraction point-spread function: Fraunhofer diffraction of the actual
//    iris polygon, |FFT(aperture)|^2, evaluated per wavelength and summed to
//    RGB. This is what produces real starbursts (2N spikes for odd blade
//    counts, N for even), their rainbow fringing, and the soft glare halo.
//    (Hullin et al. 2011, "Physically-Based Real-Time Lens Flare Rendering";
//    Flare7K's glare/streak/shimmer decomposition.)
//  - Thin-film anti-reflection coating reflectance per wavelength, which is
//    what gives lens ghosts their characteristic magenta/green/amber hues.
//  - Procedural lens dirt (dust discs, smudges, fibres, fingerprint arcs).

import { DataTexture, DataUtils, HalfFloatType, LinearFilter, RGBAFormat, ClampToEdgeWrapping, CanvasTexture, SRGBColorSpace, NoColorSpace, LinearMipmapLinearFilter } from 'three'
import type { LensSpec } from './lenses'

// --- FFT ---------------------------------------------------------------------

function fft1d(re: Float32Array, im: Float32Array, n: number, stride: number, offset: number): void {
  // in-place iterative radix-2 Cooley–Tukey on a strided slice
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const a = offset + i * stride, b = offset + j * stride
      let t = re[a]; re[a] = re[b]; re[b] = t
      t = im[a]; im[a] = im[b]; im[b] = t
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    const wr = Math.cos(ang), wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0
      for (let k = 0; k < len / 2; k++) {
        const a = offset + (i + k) * stride, b = offset + (i + k + len / 2) * stride
        const xr = re[b] * cr - im[b] * ci
        const xi = re[b] * ci + im[b] * cr
        re[b] = re[a] - xr; im[b] = im[a] - xi
        re[a] += xr; im[a] += xi
        const ncr = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = ncr
      }
    }
  }
}

function fft2d(re: Float32Array, im: Float32Array, n: number): void {
  for (let y = 0; y < n; y++) fft1d(re, im, n, 1, y * n)
  for (let x = 0; x < n; x++) fft1d(re, im, n, n, x)
}

// --- aperture ----------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Rasterise the iris (as seen through the stop at f/N) into an n×n grid. */
function aperture(n: number, radius: number, blades: number, curvature: number, rotation: number, dust: number, seed: number): Float32Array {
  const a = new Float32Array(n * n)
  const c = n / 2
  const seg = blades >= 3 ? (Math.PI * 2) / blades : 0
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const dx = x - c + 0.5, dy = y - c + 0.5
    const r = Math.hypot(dx, dy)
    let edge = radius
    if (blades >= 3) {
      const ang = Math.atan2(dy, dx) + rotation
      const d = (((ang % seg) + seg) % seg) - seg / 2
      const poly = radius * (Math.cos(Math.PI / blades) / Math.cos(d))
      edge = poly + (radius - poly) * curvature
    }
    // 1px antialiased edge
    a[y * n + x] = Math.min(1, Math.max(0, edge - r + 0.5))
  }
  // dust / scratches on the stop add "shimmer" (fine radial glare streaks)
  if (dust > 0) {
    const rnd = mulberry32(seed)
    const count = Math.round(dust * 60)
    for (let i = 0; i < count; i++) {
      const px = c + (rnd() - 0.5) * radius * 1.8, py = c + (rnd() - 0.5) * radius * 1.8
      const s = 0.6 + rnd() * 2.2
      for (let y = Math.floor(py - s); y <= py + s; y++) for (let x = Math.floor(px - s); x <= px + s; x++) {
        if (x < 0 || y < 0 || x >= n || y >= n) continue
        if (Math.hypot(x - px, y - py) <= s) a[y * n + x] *= 0.05
      }
    }
    // a couple of hair-thin scratches
    for (let i = 0; i < Math.round(dust * 4); i++) {
      const ang = rnd() * Math.PI, len = radius * (0.5 + rnd())
      const ox = c + (rnd() - 0.5) * radius, oy = c + (rnd() - 0.5) * radius
      for (let t = -len / 2; t < len / 2; t += 0.5) {
        const x = Math.round(ox + Math.cos(ang) * t), y = Math.round(oy + Math.sin(ang) * t)
        if (x >= 0 && y >= 0 && x < n && y < n) a[y * n + x] *= 0.2
      }
    }
  }
  return a
}

// --- spectral -> RGB (Wyman, Sloan & Shirley 2013 analytic CIE 1931 fit) --------

function g(x: number, mu: number, s1: number, s2: number): number {
  const t = (x - mu) / (x < mu ? s1 : s2)
  return Math.exp(-0.5 * t * t)
}
function wavelengthToLinearSRGB(nm: number): [number, number, number] {
  const X = 1.056 * g(nm, 599.8, 37.9, 31) + 0.362 * g(nm, 442, 16, 26.7) - 0.065 * g(nm, 501.1, 20.4, 26.2)
  const Y = 0.821 * g(nm, 568.8, 46.9, 40.5) + 0.286 * g(nm, 530.9, 16.3, 31.1)
  const Z = 1.217 * g(nm, 437, 11.8, 36) + 0.681 * g(nm, 459, 26, 13.8)
  return [
    Math.max(0, 3.2406 * X - 1.5372 * Y - 0.4986 * Z),
    Math.max(0, -0.9689 * X + 1.8758 * Y + 0.0415 * Z),
    Math.max(0, 0.0557 * X - 0.204 * Y + 1.057 * Z),
  ]
}

const WAVELENGTHS = [410, 440, 470, 500, 530, 560, 590, 620, 650, 680]
const SPECTRAL_RGB = WAVELENGTHS.map(wavelengthToLinearSRGB)
const SPECTRAL_NORM = SPECTRAL_RGB.reduce((s, c) => [s[0] + c[0], s[1] + c[1], s[2] + c[2]], [0, 0, 0])

export interface PSFResult {
  texture: DataTexture
  size: number
  /** texel value * density = fraction of source energy landing in that texel */
  density: number
  /** fraction of energy outside the Airy core (how much a highlight spreads) */
  glareFraction: number
}

const psfCache = new Map<string, PSFResult>()

const halfStop = (fNumber: number): number => Math.round(fNumber * 2) / 2
/** how far the iris is open, 1 = wide open */
const openness = (lens: LensSpec, stop: number): number => Math.min(1, Math.max(0.12, lens.tStopMin / Math.max(stop, lens.tStopMin)))
/** the opening's radius, 1 = wide open: the star is as much larger as this is smaller */
const irisRadius = (lens: LensSpec, stop: number): number => 0.45 + 0.55 * openness(lens, stop)

/** The star is worked out per half stop; drawn this much larger it grows evenly in between, instead of in jumps. */
export const starScale = (lens: LensSpec, fNumber: number): number => irisRadius(lens, halfStop(fNumber)) / irisRadius(lens, fNumber)

/**
 * Diffraction PSF of the lens at a given stop. Smaller apertures (higher
 * f-numbers) diffract more, which is why starbursts appear when stopping
 * down: we model that by shrinking the aperture in the FFT grid.
 */
export function computePSF(lens: LensSpec, fNumber: number, size = 256): PSFResult {
  const stop = halfStop(fNumber)
  const key = [lens.irisBlades, lens.bladeCurvature.toFixed(2), lens.starburst.toFixed(2), lens.veilingGlare.toFixed(2), stop, size].join('|')
  const hit = psfCache.get(key)
  if (hit != null) return hit

  const n = size
  const out = new Float32Array(n * n * 4)
  // aperture radius in grid cells; stopping down -> smaller -> wider PSF
  const open = openness(lens, stop)
  const radius = n * 0.16 * irisRadius(lens, stop)
  // blades show more when stopped down (curved blades straighten out)
  const curvature = Math.min(1, lens.bladeCurvature * (0.35 + 0.65 * open))
  const ap = aperture(n, radius, lens.irisBlades, curvature, 0.3, lens.veilingGlare * 0.6 + 0.1, 1234)
  const re = new Float32Array(n * n), im = new Float32Array(n * n)
  re.set(ap)
  fft2d(re, im, n)
  const mono = new Float32Array(n * n)
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    // fftshift so the zero frequency is in the centre
    const sx = (x + n / 2) % n, sy = (y + n / 2) % n
    const i = sy * n + sx
    mono[y * n + x] = re[i] * re[i] + im[i] * im[i]
  }
  // wavelength scaling: the pattern scales linearly with lambda
  const c = n / 2
  const sample = (x: number, y: number): number => {
    const ix = Math.floor(x), iy = Math.floor(y)
    if (ix < 0 || iy < 0 || ix >= n - 1 || iy >= n - 1) return 0
    const fx = x - ix, fy = y - iy
    const a = mono[iy * n + ix], b = mono[iy * n + ix + 1], cc = mono[(iy + 1) * n + ix], d = mono[(iy + 1) * n + ix + 1]
    return (a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + d * fx) * fy
  }
  let total = 0, core = 0
  const coreR = 2.2 * (n / (2 * radius)) // ~first Airy minimum
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let r = 0, gg = 0, b = 0
    for (let w = 0; w < WAVELENGTHS.length; w++) {
      const s = 550 / WAVELENGTHS[w]
      const v = sample(c + (x - c) * s, c + (y - c) * s)
      r += v * SPECTRAL_RGB[w][0]; gg += v * SPECTRAL_RGB[w][1]; b += v * SPECTRAL_RGB[w][2]
    }
    r /= SPECTRAL_NORM[0]; gg /= SPECTRAL_NORM[1]; b /= SPECTRAL_NORM[2]
    const o = (y * n + x) * 4
    const dist = Math.hypot(x - c, y - c)
    // the Airy core is already in the rendered image: keep only the spread
    const keep = Math.min(1, Math.max(0, (dist - coreR) / coreR))
    const l = (r + gg + b) / 3
    total += l
    core += l * (1 - keep)
    // radial falloff to avoid hard sprite edges
    const edge = Math.max(0, 1 - Math.pow(dist / c, 4))
    out[o] = r * keep * edge; out[o + 1] = gg * keep * edge; out[o + 2] = b * keep * edge; out[o + 3] = 1
  }
  // normalise: the texture stores the PSF relative to its peak (half floats
  // can't hold the tiny absolute values); `density` converts back to
  // "fraction of the source's energy per texel".
  let spread = 0, peak = 0
  for (let i = 0; i < n * n; i++) {
    spread += (out[i * 4] + out[i * 4 + 1] + out[i * 4 + 2]) / 3
    peak = Math.max(peak, out[i * 4], out[i * 4 + 1], out[i * 4 + 2])
  }
  const half = new Uint16Array(n * n * 4)
  const inv = peak > 0 ? 1 / peak : 0
  for (let i = 0; i < n * n * 4; i++) half[i] = DataUtils.toHalfFloat((i & 3) === 3 ? 1 : out[i] * inv)
  const tex = new DataTexture(half, n, n, RGBAFormat, HalfFloatType)
  tex.minFilter = LinearFilter
  tex.magFilter = LinearFilter
  tex.wrapS = tex.wrapT = ClampToEdgeWrapping
  tex.colorSpace = NoColorSpace
  tex.needsUpdate = true
  const density = spread > 0 ? peak / spread : 0
  const res = { texture: tex, size: n, density, glareFraction: total > 0 ? 1 - core / total : 0.1 }
  if (psfCache.size > 24) {
    const first = psfCache.keys().next().value
    if (first != null) { psfCache.get(first)?.texture.dispose(); psfCache.delete(first) }
  }
  psfCache.set(key, res)
  return res
}

// --- coatings ------------------------------------------------------------------

export type CoatingType = 'uncoated' | 'single' | 'multi' | 'modern'

/**
 * Reflectance of a single-layer quarter-wave coating (n_film on glass n_s)
 * with thickness designed for lambda0, at wavelength lambda. Multi-layer
 * coatings are approximated by stacking and averaging detuned layers.
 */
function filmReflectance(lambda: number, lambda0: number, nFilm: number, nGlass: number): number {
  const r1 = (1 - nFilm) / (1 + nFilm)
  const r2 = (nFilm - nGlass) / (nFilm + nGlass)
  const delta = (2 * Math.PI * nFilm * (lambda0 / (4 * nFilm))) / lambda * 2
  const cos2d = Math.cos(delta)
  return (r1 * r1 + r2 * r2 + 2 * r1 * r2 * cos2d) / (1 + r1 * r1 * r2 * r2 + 2 * r1 * r2 * cos2d)
}

/** RGB colour + strength of the double reflection that forms ghost i. */
export function ghostTint(coating: CoatingType, lambda0: number, ghost: number): [number, number, number] {
  const detune = [1, 0.88, 1.12, 0.94, 1.06, 0.8, 1.2, 0.97, 1.03, 0.9, 1.1, 1.0][ghost % 12]
  let rgb = [0, 0, 0]
  for (let w = 0; w < WAVELENGTHS.length; w++) {
    const l = WAVELENGTHS[w]
    let R: number
    if (coating === 'uncoated') {
      const r = (1.52 - 1) / (1.52 + 1)
      R = r * r
    } else {
      const layers = coating === 'single' ? 1 : coating === 'multi' ? 2 : 3
      R = 0
      for (let k = 0; k < layers; k++) R += filmReflectance(l, lambda0 * detune * (1 + (k - 1) * 0.12), 1.38, 1.52 + k * 0.1)
      R /= layers
      if (coating === 'modern') R *= 0.35
    }
    // a ghost involves two reflections
    const R2 = R * R
    rgb = [rgb[0] + R2 * SPECTRAL_RGB[w][0], rgb[1] + R2 * SPECTRAL_RGB[w][1], rgb[2] + R2 * SPECTRAL_RGB[w][2]]
  }
  return [rgb[0] / SPECTRAL_NORM[0], rgb[1] / SPECTRAL_NORM[1], rgb[2] / SPECTRAL_NORM[2]]
}

export function coatingFor(lens: LensSpec): { type: CoatingType; lambda0: number } {
  const type: CoatingType = lens.coating ?? (lens.veilingGlare > 0.45 ? 'single' : lens.ghostIntensity < 0.2 ? 'modern' : 'multi')
  // design wavelength nudged by the artistic coating colour so presets keep
  // their identity (amber, blue, magenta…)
  const hex = lens.coatingColor.replace('#', '')
  const r = parseInt(hex.slice(0, 2), 16), b = parseInt(hex.slice(4, 6), 16)
  const lambda0 = 520 + (b - r) * 0.35
  return { type, lambda0 }
}

// --- lens dirt -------------------------------------------------------------------

export type DirtPreset = 'clean' | 'light' | 'dusty' | 'smudged' | 'fingerprint' | 'droplets' | 'raindrops'

const dirtCache = new Map<string, CanvasTexture>()

export function dirtTexture(preset: DirtPreset, seed = 7): CanvasTexture {
  const key = `${preset}:${seed}`
  const hit = dirtCache.get(key)
  if (hit != null) return hit
  const W = 1536, H = 864
  const cv = document.createElement('canvas')
  cv.width = W; cv.height = H
  const ctx = cv.getContext('2d')!
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, W, H)
  const rnd = mulberry32(seed * 977 + preset.length)
  ctx.globalCompositeOperation = 'lighter'
  const disc = (x: number, y: number, r: number, a: number, rim: number): void => {
    const gr = ctx.createRadialGradient(x, y, 0, x, y, r)
    gr.addColorStop(0, `rgba(255,255,255,${a * (1 - rim * 0.6)})`)
    gr.addColorStop(0.82, `rgba(255,255,255,${a})`)
    gr.addColorStop(0.92, `rgba(255,255,255,${a * (1 + rim)})`)
    gr.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = gr
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill()
  }
  const amount = { clean: 0, light: 0.4, dusty: 1, smudged: 0.7, fingerprint: 0.5, droplets: 0.3, raindrops: 0.3 }[preset]
  // out-of-focus dust: soft discs with faint rims
  for (let i = 0; i < 380 * amount; i++) {
    const r = 3 + Math.pow(rnd(), 3) * 38
    disc(rnd() * W, rnd() * H, r, 0.04 + rnd() * 0.16, rnd() * 0.6)
  }
  // fine dust specks
  for (let i = 0; i < 900 * amount; i++) disc(rnd() * W, rnd() * H, 0.6 + rnd() * 2.2, 0.08 + rnd() * 0.25, 0)
  // fibres
  ctx.lineCap = 'round'
  for (let i = 0; i < 6 * amount; i++) {
    ctx.strokeStyle = `rgba(255,255,255,${0.08 + rnd() * 0.12})`
    ctx.lineWidth = 0.8 + rnd() * 1.6
    ctx.beginPath()
    const x = rnd() * W, y = rnd() * H
    ctx.moveTo(x, y)
    ctx.bezierCurveTo(x + (rnd() - 0.5) * 120, y + (rnd() - 0.5) * 120, x + (rnd() - 0.5) * 160, y + (rnd() - 0.5) * 160, x + (rnd() - 0.5) * 200, y + (rnd() - 0.5) * 200)
    ctx.stroke()
  }
  if (preset === 'smudged' || preset === 'fingerprint') {
    // wiped smudges: big elongated soft strokes
    for (let i = 0; i < 9; i++) {
      ctx.save()
      ctx.translate(rnd() * W, rnd() * H)
      ctx.rotate(rnd() * Math.PI)
      ctx.scale(1, 0.18 + rnd() * 0.3)
      const r = 120 + rnd() * 260
      const gr = ctx.createRadialGradient(0, 0, 0, 0, 0, r)
      gr.addColorStop(0, `rgba(255,255,255,${0.12 + rnd() * 0.1})`)
      gr.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.fillStyle = gr
      ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill()
      ctx.restore()
    }
  }
  if (preset === 'fingerprint') {
    const cx = W * (0.25 + rnd() * 0.5), cy = H * (0.3 + rnd() * 0.4)
    for (let k = 0; k < 34; k++) {
      ctx.strokeStyle = `rgba(255,255,255,${0.05 + rnd() * 0.05})`
      ctx.lineWidth = 2.2
      ctx.beginPath()
      ctx.ellipse(cx, cy, 18 + k * 7, 26 + k * 9.5, 0.4, Math.PI * (0.1 + rnd() * 0.3), Math.PI * (1.4 + rnd() * 0.5))
      ctx.stroke()
    }
  }
  if (preset === 'droplets') {
    for (let i = 0; i < 70; i++) {
      const x = rnd() * W, y = rnd() * H, r = 6 + Math.pow(rnd(), 2) * 40
      disc(x, y, r, 0.12, 1.2)
    }
  }
  const tex = new CanvasTexture(cv)
  tex.colorSpace = SRGBColorSpace
  // mipmaps: strongly defocused dust is read from coarse levels (smooth discs, no tap ghosts)
  tex.minFilter = LinearMipmapLinearFilter
  tex.generateMipmaps = true
  dirtCache.set(key, tex)
  return tex
}

/**
 * Water drops on the front element. Each drop is a small lens: inside it the
 * scene shows minified and flipped about the drop's centre. RGBA, linear:
 * R = coverage, G/B = offset (uv of the frame, ×coverage) from this texel to
 * where the drop shows the scene, A = rim (thick, darker edge).
 * Offsets are premultiplied by coverage so mip levels average cleanly.
 */
export const DROP_OFFSET_MAX = 0.16 // offset range in frame-height units
let dropTex: DataTexture | null = null
export function dropletTexture(seed = 11): DataTexture {
  if (dropTex != null) return dropTex
  const W = 1536, H = 864
  const data = new Uint8Array(W * H * 4)
  const cov = new Float32Array(W * H), ox = new Float32Array(W * H), oy = new Float32Array(W * H), rim = new Float32Array(W * H)
  const rnd = mulberry32(seed * 131)
  const drops: { x: number; y: number; r: number; e: number }[] = []
  // a few large drops, more medium, many small beads
  for (let i = 0; i < 260; i++) {
    const big = i < 14, mid = i < 70
    const r = big ? 34 + rnd() * 46 : mid ? 12 + rnd() * 20 : 3 + rnd() * 8
    drops.push({ x: rnd() * W, y: rnd() * H, r, e: 0.8 + rnd() * 0.35 })
  }
  for (const d of drops) {
    const ry = d.r * d.e, x0 = Math.max(0, Math.floor(d.x - d.r - 2)), x1 = Math.min(W - 1, Math.ceil(d.x + d.r + 2))
    const y0 = Math.max(0, Math.floor(d.y - ry - 2)), y1 = Math.min(H - 1, Math.ceil(d.y + ry + 2))
    // a drop images a field ~4x its own size, flipped: k < 0
    const k = -0.55
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dx = (x + 0.5 - d.x) / d.r, dy = (y + 0.5 - d.y) / ry
      const q = Math.sqrt(dx * dx + dy * dy)
      if (q >= 1) continue
      const c = Math.min(1, (1 - q) * d.r * 0.6) // ~1.5 px soft edge
      const i = y * W + x
      if (c <= cov[i]) continue
      // sample point = centre + k·(p − centre); offset = sample − p
      const offX = (k - 1) * (x + 0.5 - d.x) / H, offY = (k - 1) * (y + 0.5 - d.y) / H
      cov[i] = c; ox[i] = offX; oy[i] = offY
      rim[i] = Math.pow(q, 6)
    }
  }
  for (let i = 0; i < W * H; i++) {
    const c = cov[i]
    data[i * 4] = Math.round(c * 255)
    data[i * 4 + 1] = Math.round(Math.max(0, Math.min(1, 0.5 + 0.5 * c * ox[i] / DROP_OFFSET_MAX)) * 255)
    // texture rows run bottom-up in uv: flip y in both position and offset
    data[i * 4 + 2] = Math.round(Math.max(0, Math.min(1, 0.5 - 0.5 * c * oy[i] / DROP_OFFSET_MAX)) * 255)
    data[i * 4 + 3] = Math.round(c * rim[i] * 255)
  }
  // rows: canvas y down → uv y up
  const flipped = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++) flipped.set(data.subarray(y * W * 4, (y + 1) * W * 4), (H - 1 - y) * W * 4)
  const tex = new DataTexture(flipped, W, H, RGBAFormat)
  tex.colorSpace = NoColorSpace
  tex.minFilter = LinearMipmapLinearFilter
  tex.magFilter = LinearFilter
  tex.generateMipmaps = true
  tex.needsUpdate = true
  dropTex = tex
  return tex
}

/**
 * Depth of field from the thin-lens model. CoC limit = sensor diagonal / 1500
 * (the usual "acceptably sharp" criterion). Distances in metres.
 */
export function dofLimits(focalMm: number, N: number, focusM: number, sensorWmm: number, sensorHmm: number): { near: number; far: number; hyper: number } {
  const c = Math.hypot(sensorWmm, sensorHmm) / 1500 / 1000
  const f = focalMm / 1000
  const H = (f * f) / (N * c) + f
  const s = Math.max(focusM, f * 1.01)
  const near = (s * (H - f)) / (H + s - 2 * f)
  const far = s >= H ? Infinity : (s * (H - f)) / (H - s)
  return { near, far, hyper: H }
}
