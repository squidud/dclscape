// Parametric lens model. Every preset is just a LensSpec; the lens editor
// edits the same fields, and both the renderer and the stylised 3D lens
// graphic are driven from it.

export type LensKind = 'spherical' | 'anamorphic' | 'fisheye'

export interface LensSpec {
  id: string
  name: string
  maker: string // fictional house name, for flavour
  kind: LensKind
  // Optics
  focalMin: number // mm (zoom: min != max)
  focalMax: number
  tStopMin: number // fastest T-stop
  tStopMax: number // slowest
  squeeze: number // anamorphic squeeze factor (1 = spherical)
  minFocus: number // metres
  breathing: number // 0..1  fov change when racking focus
  // Bokeh
  irisBlades: number // 0 = perfectly round
  bladeCurvature: number // 0 straight blades .. 1 round
  catEye: number // 0..1 mechanical vignetting of bokeh towards edges
  bokehEdge: number // -1 soft centre-weighted .. +1 soap-bubble rim
  onionRings: number // 0..1 aspheric onion-ring texture in highlights
  // Image character
  sharpness: number // 0..1 (1 = clinical)
  edgeSoftness: number // 0..1 field curvature / edge falloff blur
  distortion: number // -1 pincushion .. +1 barrel
  mumps: number // anamorphic "mumps" (vertical stretch at edges)
  chromaticAberration: number // 0..1
  vignette: number // 0..1
  contrast: number // -1 low-con vintage .. +1
  halation: number // 0..1 red-orange glow around highlights
  // Flare
  flareIntensity: number // 0..2 overall
  ghostCount: number // 0..12
  ghostIntensity: number // 0..1
  streakIntensity: number // 0..2 horizontal streak (anamorphic)
  streakLength: number // 0..1 fraction of frame
  streakColor: string // hex
  coatingColor: string // hex tint of ghosts (blue, amber, magenta)
  veilingGlare: number // 0..1 contrast loss when the sun is in frame
  starburst: number // 0..1 diffraction spikes from the iris
  /** image circle diameter, mm (defaults by lens family) */
  coverage?: number
  coating?: 'uncoated' | 'single' | 'multi' | 'modern' // AR coating generation (ghost colours)
  /** tilt-shift lens: maximum tilt, degrees (Scheimpflug: tilts the plane of focus) */
  tiltMax?: number
  /** tilt-shift lens: maximum shift, mm (moves the frame across the image circle) */
  shiftMax?: number
  // Graphics
  accent: string // ring colour on the 3D model
  barrel: 'black' | 'silver' | 'white' | 'bronze'
}

export const SPHERICAL_BASE: Omit<LensSpec, 'id' | 'name' | 'maker' | 'focalMin' | 'focalMax'> = {
  kind: 'spherical',
  tStopMin: 1.5,
  tStopMax: 22,
  squeeze: 1,
  minFocus: 0.35,
  breathing: 0.15,
  irisBlades: 11,
  bladeCurvature: 0.9,
  catEye: 0.35,
  bokehEdge: 0.15,
  onionRings: 0.05,
  sharpness: 0.85,
  edgeSoftness: 0.15,
  distortion: 0.05,
  mumps: 0,
  chromaticAberration: 0.12,
  vignette: 0.25,
  contrast: 0.1,
  halation: 0.05,
  flareIntensity: 0.6,
  ghostCount: 6,
  ghostIntensity: 0.35,
  streakIntensity: 0,
  streakLength: 0.3,
  streakColor: '#9fc4ff',
  coatingColor: '#7fb0ff',
  veilingGlare: 0.15,
  starburst: 0.25,
  accent: '#e8e8e8',
  barrel: 'black',
}

const ANA_BASE: Omit<LensSpec, 'id' | 'name' | 'maker' | 'focalMin' | 'focalMax'> = {
  ...SPHERICAL_BASE,
  kind: 'anamorphic',
  tStopMin: 2.3,
  squeeze: 2,
  minFocus: 0.9,
  breathing: 0.35,
  irisBlades: 9,
  bladeCurvature: 0.85,
  catEye: 0.25,
  bokehEdge: 0.35,
  sharpness: 0.65,
  edgeSoftness: 0.45,
  distortion: 0.25,
  mumps: 0.35,
  chromaticAberration: 0.3,
  vignette: 0.4,
  contrast: -0.05,
  halation: 0.12,
  flareIntensity: 1,
  ghostCount: 7,
  ghostIntensity: 0.45,
  streakIntensity: 1.2,
  streakLength: 0.85,
  streakColor: '#4f8dff',
  coatingColor: '#5b8cff',
  veilingGlare: 0.3,
  starburst: 0.05,
  accent: '#d23a3a',
}

export const LENS_PRESETS: LensSpec[] = [
  // --- Drone & action -----------------------------------------------------
  { ...SPHERICAL_BASE, id: 'toy-fixed', name: 'Toy Drone Fixed-Focus 2mm', maker: 'Generic', focalMin: 2.1, focalMax: 2.1, tStopMin: 2.4, tStopMax: 2.4, minFocus: 0.5, irisBlades: 0, bladeCurvature: 1, sharpness: 0.3, edgeSoftness: 0.85, distortion: 0.55, chromaticAberration: 0.9, vignette: 0.55, contrast: -0.35, halation: 0.15, flareIntensity: 1.4, ghostCount: 6, ghostIntensity: 0.7, veilingGlare: 0.7, coatingColor: '#9cff6a', starburst: 0.1, coating: 'single', accent: '#ff4d6d', barrel: 'white' },
  { ...SPHERICAL_BASE, id: 'budget-wide', name: 'Budget Drone Wide 3.4mm', maker: 'Generic', focalMin: 3.4, focalMax: 3.4, tStopMin: 2.2, tStopMax: 2.2, minFocus: 0.8, irisBlades: 0, bladeCurvature: 1, sharpness: 0.5, edgeSoftness: 0.6, distortion: 0.3, chromaticAberration: 0.6, vignette: 0.4, contrast: -0.15, flareIntensity: 1.1, ghostCount: 5, ghostIntensity: 0.5, veilingGlare: 0.45, coatingColor: '#c86bff', starburst: 0.1, accent: '#7a7a7a', barrel: 'black' },
  { ...SPHERICAL_BASE, id: 'drone-24', name: 'Drone 24mm-eq Fixed', maker: 'Aerial', focalMin: 6.7, focalMax: 6.7, tStopMin: 1.8, tStopMax: 11, irisBlades: 0, bladeCurvature: 1, sharpness: 0.75, edgeSoftness: 0.3, chromaticAberration: 0.25, vignette: 0.3, distortion: 0.12, flareIntensity: 0.8, ghostCount: 4, coatingColor: '#62ff9c', starburst: 0.15, accent: '#9aa0a6', barrel: 'silver' },
  { ...SPHERICAL_BASE, id: 'drone-43-24', name: 'Pro Drone 4/3 12mm', maker: 'Aerial', focalMin: 12.3, focalMax: 12.3, tStopMin: 2.8, tStopMax: 11, irisBlades: 7, bladeCurvature: 0.6, sharpness: 0.88, distortion: 0.06, coatingColor: '#ff8f4d', accent: '#f0a000' },
  { ...SPHERICAL_BASE, id: 'drone-tele', name: 'Drone Tele 70mm-eq', maker: 'Aerial', focalMin: 19, focalMax: 19, tStopMin: 2.8, tStopMax: 8, irisBlades: 7, bladeCurvature: 0.5, sharpness: 0.8, edgeSoftness: 0.2, accent: '#f0a000' },
  { ...SPHERICAL_BASE, kind: 'fisheye', id: 'fpv-wide', name: 'FPV Action Ultra-Wide', maker: 'Aerial', focalMin: 2.7, focalMax: 2.7, tStopMin: 2.5, tStopMax: 2.5, irisBlades: 0, sharpness: 0.7, edgeSoftness: 0.5, distortion: 0.85, chromaticAberration: 0.45, vignette: 0.35, flareIntensity: 0.9, ghostCount: 3, coatingColor: '#c86bff', minFocus: 0.1, accent: '#3cb4ff' },
  // --- Cinema primes ------------------------------------------------------
  { ...SPHERICAL_BASE, id: 'master-18', name: 'Master Prime 18mm', maker: 'Zenith', focalMin: 18, focalMax: 18, tStopMin: 1.3, sharpness: 0.95, distortion: 0.08, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff', accent: '#e8e8e8' },
  { ...SPHERICAL_BASE, id: 'master-35', name: 'Master Prime 35mm', maker: 'Zenith', focalMin: 35, focalMax: 35, tStopMin: 1.3, sharpness: 0.95, distortion: 0.02, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff' },
  { ...SPHERICAL_BASE, id: 'master-50', name: 'Master Prime 50mm', maker: 'Zenith', focalMin: 50, focalMax: 50, tStopMin: 1.3, sharpness: 0.95, distortion: 0, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff' },
  { ...SPHERICAL_BASE, id: 'master-100', name: 'Master Prime 100mm', maker: 'Zenith', focalMin: 100, focalMax: 100, tStopMin: 1.3, sharpness: 0.95, distortion: -0.02, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff' },
  { ...SPHERICAL_BASE, id: 'super-speed-25', name: 'Vintage Super Speed 25mm', maker: 'Kestrel', focalMin: 25, focalMax: 25, tStopMin: 1.3, irisBlades: 6, bladeCurvature: 0.2, sharpness: 0.55, edgeSoftness: 0.45, contrast: -0.35, halation: 0.3, chromaticAberration: 0.35, vignette: 0.5, flareIntensity: 1.3, ghostCount: 9, ghostIntensity: 0.65, veilingGlare: 0.55, coatingColor: '#ffb04d', starburst: 0.5, accent: '#c9a25a', barrel: 'bronze' },
  { ...SPHERICAL_BASE, id: 'helios-58', name: 'Swirl 58mm f/2', maker: 'Volga', focalMin: 58, focalMax: 58, tStopMin: 2.1, irisBlades: 8, bladeCurvature: 0.3, catEye: 0.9, bokehEdge: 0.7, onionRings: 0.2, sharpness: 0.5, edgeSoftness: 0.6, contrast: -0.25, halation: 0.25, flareIntensity: 1.1, ghostCount: 5, coatingColor: '#ff7a3c', veilingGlare: 0.5, starburst: 0.6, accent: '#c0c0c0', barrel: 'silver' },
  // --- Tilt-shift ---------------------------------------------------------
  // Perspective-control lenses: a large image circle lets the frame shift
  // (rise/fall keeps verticals straight), and tilting the optics swings the
  // plane of focus (Scheimpflug). Reverse tilt on an aerial gives the
  // "miniature" look. Shift and tilt rotate together with the TS rotation.
  { ...SPHERICAL_BASE, id: 'ts-17', name: 'Tilt-Shift 17mm', maker: 'Lumen', focalMin: 17, focalMax: 17, tStopMin: 4.2, tStopMax: 22, minFocus: 0.25, breathing: 0.05, irisBlades: 8, bladeCurvature: 0.4, sharpness: 0.9, edgeSoftness: 0.15, distortion: 0.05, chromaticAberration: 0.25, vignette: 0.3, flareIntensity: 0.7, ghostCount: 5, coatingColor: '#62ff9c', coverage: 67, tiltMax: 6.5, shiftMax: 12, accent: '#e03131' },
  { ...SPHERICAL_BASE, id: 'ts-24', name: 'Tilt-Shift 24mm', maker: 'Lumen', focalMin: 24, focalMax: 24, tStopMin: 3.6, tStopMax: 22, minFocus: 0.21, breathing: 0.05, irisBlades: 8, bladeCurvature: 0.4, sharpness: 0.92, edgeSoftness: 0.12, distortion: 0.03, chromaticAberration: 0.2, vignette: 0.25, coatingColor: '#62ff9c', coverage: 67, tiltMax: 8.5, shiftMax: 12, accent: '#e03131' },
  { ...SPHERICAL_BASE, id: 'ts-45', name: 'Tilt-Shift 45mm', maker: 'Lumen', focalMin: 45, focalMax: 45, tStopMin: 2.9, tStopMax: 22, minFocus: 0.4, breathing: 0.06, irisBlades: 8, bladeCurvature: 0.5, sharpness: 0.9, edgeSoftness: 0.1, distortion: 0, chromaticAberration: 0.15, vignette: 0.2, coatingColor: '#62ff9c', coverage: 67, tiltMax: 8, shiftMax: 11, accent: '#e03131' },
  { ...SPHERICAL_BASE, id: 'ts-90', name: 'Tilt-Shift 90mm', maker: 'Lumen', focalMin: 90, focalMax: 90, tStopMin: 2.9, tStopMax: 32, minFocus: 0.39, breathing: 0.08, irisBlades: 9, bladeCurvature: 0.6, sharpness: 0.92, edgeSoftness: 0.08, distortion: -0.01, chromaticAberration: 0.1, vignette: 0.15, coatingColor: '#62ff9c', coverage: 67, tiltMax: 10, shiftMax: 12, accent: '#e03131' },
  { ...SPHERICAL_BASE, id: 'ts-135', name: 'Tilt-Shift 135mm Macro', maker: 'Lumen', focalMin: 135, focalMax: 135, tStopMin: 4.1, tStopMax: 32, minFocus: 0.49, breathing: 0.1, irisBlades: 9, bladeCurvature: 0.7, sharpness: 0.95, edgeSoftness: 0.05, distortion: 0, chromaticAberration: 0.08, vignette: 0.1, coatingColor: '#62ff9c', coverage: 67, tiltMax: 10, shiftMax: 12, accent: '#e03131' },
  // --- Cinema zooms -------------------------------------------------------
  { ...SPHERICAL_BASE, id: 'heli-zoom', name: 'Heli Cine Zoom 25-300', maker: 'Fujiwara', focalMin: 25, focalMax: 300, tStopMin: 3.5, tStopMax: 22, minFocus: 1.2, breathing: 0.1, irisBlades: 9, sharpness: 0.85, distortion: 0.04, chromaticAberration: 0.2, ghostCount: 10, ghostIntensity: 0.3, coatingColor: '#5cff9d', accent: '#e8e8e8', barrel: 'white' },
  { ...SPHERICAL_BASE, id: 'optimo-24-290', name: 'Studio Zoom 24-290', maker: 'Oriel', focalMin: 24, focalMax: 290, tStopMin: 2.8, minFocus: 1.2, irisBlades: 9, sharpness: 0.88, ghostCount: 9, coatingColor: '#ffa24d', accent: '#e8e8e8', barrel: 'white' },
  // --- period zooms for the historical bodies ---
  // 16 mm reportage zoom (1960s-70s news/doc): 10x, single-coated, soft wide open,
  // heavy breathing, warm veiling flare
  { ...SPHERICAL_BASE, id: 'vintage-16-zoom', name: '16mm Reporter Zoom 12-120', maker: 'Angelot', focalMin: 12, focalMax: 120, tStopMin: 2.5, tStopMax: 22, minFocus: 1.5, breathing: 0.45, irisBlades: 6, bladeCurvature: 0.2, catEye: 0.5, sharpness: 0.5, edgeSoftness: 0.55, distortion: 0.2, chromaticAberration: 0.5, vignette: 0.45, contrast: -0.35, halation: 0.2, flareIntensity: 1.3, ghostCount: 9, ghostIntensity: 0.6, veilingGlare: 0.75, coatingColor: '#ffb04d', starburst: 0.35, coating: 'single', coverage: 13, accent: '#c0c0c0', barrel: 'black' },
  // 2/3" broadcast ENG servo zoom (1990s news helicopters): 14x, fast at the
  // wide end, strong lateral CA and barrel distortion wide, purple-blue ghosts
  { ...SPHERICAL_BASE, id: 'eng-servo-zoom', name: 'ENG Servo Zoom 8.5-119', maker: 'Fujiwara', focalMin: 8.5, focalMax: 119, tStopMin: 1.9, tStopMax: 16, minFocus: 0.9, breathing: 0.3, irisBlades: 6, bladeCurvature: 0.15, sharpness: 0.68, edgeSoftness: 0.35, distortion: 0.3, chromaticAberration: 0.55, vignette: 0.3, contrast: -0.1, flareIntensity: 1.1, ghostCount: 10, ghostIntensity: 0.45, veilingGlare: 0.5, coatingColor: '#8c7cff', starburst: 0.3, coating: 'multi', coverage: 11.5, accent: '#2b2b2b', barrel: 'black' },
  // consumer camcorder 12x zoom (1/3" CCD): two-blade diamond iris, soft corners
  { ...SPHERICAL_BASE, id: 'camcorder-zoom', name: 'Camcorder Zoom 4.5-54', maker: 'Generic', focalMin: 4.5, focalMax: 54, tStopMin: 1.8, tStopMax: 11, minFocus: 0.8, breathing: 0.3, irisBlades: 4, bladeCurvature: 0, sharpness: 0.45, edgeSoftness: 0.6, distortion: 0.35, chromaticAberration: 0.6, vignette: 0.4, contrast: -0.2, flareIntensity: 1.25, ghostCount: 6, ghostIntensity: 0.55, veilingGlare: 0.6, coatingColor: '#9cff6a', starburst: 0.2, coating: 'single', coverage: 6.2, accent: '#7a7a7a', barrel: 'black' },
  { ...SPHERICAL_BASE, id: 'drone-zoom', name: 'Drone Gimbal Zoom 24-105', maker: 'Aerial', focalMin: 24, focalMax: 105, tStopMin: 4, tStopMax: 16, irisBlades: 7, bladeCurvature: 0.4, sharpness: 0.8, accent: '#f0a000' },
  // --- Anamorphic ---------------------------------------------------------
  { ...ANA_BASE, id: 'ana-c40', name: 'Classic 2x C-Series 40mm', maker: 'Pantheon', focalMin: 40, focalMax: 40, tStopMin: 2.8, sharpness: 0.55, edgeSoftness: 0.55, mumps: 0.5, distortion: 0.3, contrast: -0.15, streakIntensity: 1.5, streakColor: '#3f7bff', coatingColor: '#4a7dff' },
  { ...ANA_BASE, id: 'ana-c75', name: 'Classic 2x C-Series 75mm', maker: 'Pantheon', focalMin: 75, focalMax: 75, tStopMin: 2.5, sharpness: 0.6, edgeSoftness: 0.45, mumps: 0.4, streakIntensity: 1.4, streakColor: '#3f7bff' },
  { ...ANA_BASE, id: 'ana-master-50', name: 'Master Anamorphic 2x 50mm', maker: 'Zenith', focalMin: 50, focalMax: 50, tStopMin: 1.9, sharpness: 0.9, edgeSoftness: 0.15, mumps: 0.1, distortion: 0.08, chromaticAberration: 0.1, contrast: 0.1, streakIntensity: 0.55, streakColor: '#7aa7ff', ghostIntensity: 0.25, flareIntensity: 0.6, coatingColor: '#9a7bff', accent: '#e8e8e8' },
  { ...ANA_BASE, id: 'ana-orion-1-8', name: 'Orion 1.8x Amber 32mm', maker: 'Atlas-Kai', focalMin: 32, focalMax: 32, squeeze: 1.8, tStopMin: 2, streakColor: '#ffa83c', coatingColor: '#ff9a3c', streakIntensity: 1.3, halation: 0.2, accent: '#ff8c1a', barrel: 'black' },
  { ...ANA_BASE, id: 'ana-1-5', name: 'Hawk-Eye 1.5x 45mm', maker: 'Vantage', focalMin: 45, focalMax: 45, squeeze: 1.5, tStopMin: 2.2, streakColor: '#6aa0ff', mumps: 0.25, accent: '#2fa8ff', barrel: 'black' },
  { ...ANA_BASE, id: 'ana-1-33', name: 'Drone 1.33x Adapter', maker: 'Aerial', focalMin: 12.3, focalMax: 12.3, squeeze: 1.33, tStopMin: 2.8, tStopMax: 11, irisBlades: 7, sharpness: 0.7, streakIntensity: 0.9, streakColor: '#5b8cff', accent: '#f0a000' },
  { ...ANA_BASE, id: 'ana-vintage-gold', name: 'Golden Era 2x 50mm', maker: 'Lomo-Rus', focalMin: 50, focalMax: 50, tStopMin: 2.8, irisBlades: 11, sharpness: 0.45, edgeSoftness: 0.7, contrast: -0.4, halation: 0.35, chromaticAberration: 0.5, vignette: 0.6, veilingGlare: 0.6, streakColor: '#ffcf6a', coatingColor: '#ffcf6a', onionRings: 0.3, accent: '#c9a25a', barrel: 'bronze' },
  { ...ANA_BASE, id: 'ana-zoom', name: 'Anamorphic Zoom 2x 48-550', maker: 'Pantheon', focalMin: 48, focalMax: 550, tStopMin: 4.5, minFocus: 1.5, breathing: 0.2, sharpness: 0.6, streakIntensity: 1.1 },
]

export function getLens(id: string, custom: LensSpec[]): LensSpec {
  return custom.find(l => l.id === id) ?? LENS_PRESETS.find(l => l.id === id) ?? LENS_PRESETS[0]
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

/** lateral chromatic aberration the camera pass applies for this lens */
export function lensCa(l: LensSpec): number {
  return l.chromaticAberration * (1.4 - l.sharpness * 0.6)
}

/**
 * Overscan a lens needs (1 = none): how much wider than the frame the scene must be
 * rendered so the lens model (CameraPass distort(): barrel, anamorphic mumps, and the
 * colour fringe's radial scale) never samples outside it. Without it the edge pixels
 * repeat in a smeared strip along the sides. The extra field is rendered, not cropped,
 * so the focal length and the framing at the centre stay as set.
 */
export function lensFill(distortion: number, mumps: number, ca: number, aspect: number): number {
  if (distortion <= 0 && mumps <= 0 && ca <= 0) return 1
  const grow = 1 + Math.abs(ca) * 0.004
  let m = 0
  const N = 48
  for (let i = 0; i <= N; i++) {
    const t = i / N
    for (const [u, v] of [[t, 0], [t, 1], [0, t], [1, t]]) {
      const px = (u - 0.5) * aspect, py = v - 0.5
      const r2 = px * px + py * py
      const f = 1 + distortion * 0.12 * r2 - distortion * 0.03 * r2 * r2
      const sx = px * f / aspect, sy = py * f * (1 + mumps * 0.08 * px * px)
      m = Math.max(m, Math.abs(sx) * grow, Math.abs(sy) * grow)
    }
  }
  // to the last half texel of a 4K frame, as sampleScene() clamps
  return Math.max(1, m / 0.4995)
}

/** Image circle of a lens: what sensor size it was designed to cover. */
export function lensCoverage(l: LensSpec): number {
  if (l.coverage != null) return l.coverage
  const id = l.id
  if (id.startsWith('toy')) return 4.6
  if (id.startsWith('budget')) return 6.5
  if (id.startsWith('fpv')) return 8.5
  if (id === 'drone-24') return 12.5
  if (id.startsWith('drone') || id === 'ana-1-33') return 22
  return 46
}
