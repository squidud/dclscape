// Output transforms. DCLScape renders scene-linear Rec.709/sRGB-primaries,
// D65, with exposure applied so that an 18% grey card lands at 0.18.
// Log output re-encodes that into a camera-native log curve + gamut so the
// result can be dropped straight into a grading pipeline with the vendor LUT.

export type LogCurveId = 'slog3' | 'logc3' | 'vlog' | 'applelog' | 'acescct' | 'linear'
export type GamutId = 'rec709' | 'sgamut3cine' | 'awg3' | 'vgamut' | 'rec2020' | 'ap1'

export interface LogFormat {
  id: string
  name: string
  curve: LogCurveId
  gamut: GamutId
  note: string
}

export const LOG_FORMATS: LogFormat[] = [
  { id: 'slog3', name: 'S-Log3 / S-Gamut3.Cine', curve: 'slog3', gamut: 'sgamut3cine', note: 'Sony. Use the S-Gamut3.Cine/S-Log3 to Rec.709 LUT.' },
  { id: 'logc3', name: 'LogC3 (EI 800) / AWG3', curve: 'logc3', gamut: 'awg3', note: 'ARRI ALEXA classic. Use LogC3 to Rec.709 LUT.' },
  { id: 'vlog', name: 'V-Log / V-Gamut', curve: 'vlog', gamut: 'vgamut', note: 'Panasonic VariCam / LUMIX.' },
  { id: 'applelog', name: 'Apple Log / Rec.2020', curve: 'applelog', gamut: 'rec2020', note: 'Apple Log, BT.2020 primaries.' },
  { id: 'acescct', name: 'ACEScct / AP1', curve: 'acescct', gamut: 'ap1', note: 'ACES working space for colourist pipelines.' },
  { id: 'linear', name: 'Scene Linear / Rec.709 (EXR)', curve: 'linear', gamut: 'rec709', note: 'Unencoded linear light. Best with EXR.' },
]

export const CURVE_INDEX: Record<LogCurveId, number> = { linear: 0, slog3: 1, logc3: 2, vlog: 3, applelog: 4, acescct: 5 }

// GLSL implementations of the published encoding functions.
export const LOG_GLSL = /* glsl */ `
float log10f(float x) { return log(x) / log(10.0); }
float encSLog3(float x) {
  return x >= 0.01125 ? (420.0 + log10f((x + 0.01) / 0.19) * 261.5) / 1023.0
                      : (x * (171.2102946929 - 95.0) / 0.01125 + 95.0) / 1023.0;
}
float encLogC3(float x) {
  return x > 0.010591 ? 0.247190 * log10f(5.555556 * x + 0.052272) + 0.385537
                      : 5.367655 * x + 0.092809;
}
float encVLog(float x) {
  return x < 0.01 ? 5.6 * x + 0.125 : 0.241514 * log10f(x + 0.00873) + 0.598206;
}
float encAppleLog(float x) {
  const float R0 = -0.05641088, Rt = 0.01, c = 47.28711236;
  const float b = 0.00964052, g = 0.08550479, d = 0.69336945;
  if (x >= Rt) return g * log2(x + b) + d;
  if (x >= R0) return c * (x - R0) * (x - R0);
  return 0.0;
}
float encACEScct(float x) {
  return x <= 0.0078125 ? 10.5402377416545 * x + 0.0729055341958355
                        : (log2(x) + 9.72) / 17.52;
}
vec3 encodeLog(vec3 c, int curve) {
  if (curve == 1) return vec3(encSLog3(c.r), encSLog3(c.g), encSLog3(c.b));
  if (curve == 2) return vec3(encLogC3(c.r), encLogC3(c.g), encLogC3(c.b));
  if (curve == 3) return vec3(encVLog(c.r), encVLog(c.g), encVLog(c.b));
  if (curve == 4) return vec3(encAppleLog(c.r), encAppleLog(c.g), encAppleLog(c.b));
  if (curve == 5) return vec3(encACEScct(c.r), encACEScct(c.g), encACEScct(c.b));
  return c;
}
`

// --- gamut matrices, derived from published primaries ----------------------

type XY = [number, number]
interface Primaries { r: XY; g: XY; b: XY; w: XY }
const D65: XY = [0.3127, 0.329]
const ACES_W: XY = [0.32168, 0.33767]

const PRIMARIES: Record<GamutId, Primaries> = {
  rec709: { r: [0.64, 0.33], g: [0.3, 0.6], b: [0.15, 0.06], w: D65 },
  sgamut3cine: { r: [0.766, 0.275], g: [0.225, 0.8], b: [0.089, -0.087], w: D65 },
  awg3: { r: [0.684, 0.313], g: [0.221, 0.848], b: [0.0861, -0.102], w: D65 },
  vgamut: { r: [0.73, 0.28], g: [0.165, 0.84], b: [0.1, -0.03], w: D65 },
  rec2020: { r: [0.708, 0.292], g: [0.17, 0.797], b: [0.131, 0.046], w: D65 },
  ap1: { r: [0.713, 0.293], g: [0.165, 0.83], b: [0.128, 0.044], w: ACES_W },
}

type M3 = number[] // row-major 3x3

const mul = (a: M3, b: M3): M3 => {
  const r: M3 = []
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r.push(a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j])
  return r
}
const inv = (m: M3): M3 => {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g
  const det = a * A + b * B + c * C
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map(v => v / det)
}
const xyz = ([x, y]: XY): number[] => [x / y, 1, (1 - x - y) / y]

function rgbToXYZ(p: Primaries): M3 {
  const [r, g, b] = [xyz(p.r), xyz(p.g), xyz(p.b)]
  const m: M3 = [r[0], g[0], b[0], r[1], g[1], b[1], r[2], g[2], b[2]]
  const w = xyz(p.w)
  const mi = inv(m)
  const s = [0, 1, 2].map(i => mi[i * 3] * w[0] + mi[i * 3 + 1] * w[1] + mi[i * 3 + 2] * w[2])
  return [m[0] * s[0], m[1] * s[1], m[2] * s[2], m[3] * s[0], m[4] * s[1], m[5] * s[2], m[6] * s[0], m[7] * s[1], m[8] * s[2]]
}

const BRADFORD: M3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296]
function bradford(src: XY, dst: XY): M3 {
  const s = xyz(src), d = xyz(dst)
  const cs = [0, 1, 2].map(i => BRADFORD[i * 3] * s[0] + BRADFORD[i * 3 + 1] * s[1] + BRADFORD[i * 3 + 2] * s[2])
  const cd = [0, 1, 2].map(i => BRADFORD[i * 3] * d[0] + BRADFORD[i * 3 + 1] * d[1] + BRADFORD[i * 3 + 2] * d[2])
  const scale: M3 = [cd[0] / cs[0], 0, 0, 0, cd[1] / cs[1], 0, 0, 0, cd[2] / cs[2]]
  return mul(inv(BRADFORD), mul(scale, BRADFORD))
}

/** Row-major matrix converting linear Rec.709 to the target gamut. */
export function rec709To(gamut: GamutId): M3 {
  const src = PRIMARIES.rec709, dst = PRIMARIES[gamut]
  let toXYZ = rgbToXYZ(src)
  if (dst.w[0] !== src.w[0]) toXYZ = mul(bradford(src.w, dst.w), toXYZ)
  return mul(inv(rgbToXYZ(dst)), toXYZ)
}

// --- white balance (Kelvin -> RGB gain), Tanner Helland approximation ------
export function kelvinToRGB(k: number): [number, number, number] {
  const t = k / 100
  let r: number, g: number, b: number
  if (t <= 66) {
    r = 255
    g = 99.4708025861 * Math.log(t) - 161.1195681661
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592)
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492)
    b = 255
  }
  const c = (v: number): number => Math.min(255, Math.max(0, v)) / 255
  // sRGB-encoded -> linear
  const lin = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
  return [lin(c(r)), lin(c(g)), lin(c(b))]
}

/** Gains that neutralise an illuminant of `kelvin` back to D65 (~6500K). */
export function whiteBalanceGains(kelvin: number, tint: number): [number, number, number] {
  const ref = kelvinToRGB(6500)
  const src = kelvinToRGB(kelvin)
  const g = [ref[0] / src[0], ref[1] / src[1], ref[2] / src[2]]
  const lum = 0.2126 * g[0] + 0.7152 * g[1] + 0.0722 * g[2]
  return [g[0] / lum, (g[1] / lum) * (1 - tint * 0.15), g[2] / lum]
}
