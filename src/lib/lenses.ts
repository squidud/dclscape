// Real lenses are named only to say what is simulated; DCLScape is not affiliated
// with their makers. Focal length, stops, close focus and size are the makers'
// figures; distortion marked "Lensfun" is measured data from the Lensfun project
// (https://lensfun.github.io, CC BY-SA 3.0) converted to this model's one number.
// Colour fringing of the Sony GM II, Canon RF and TS-E 24 mm follows Lensfun too. Flare,
// sharpness and bokeh character are estimates, leaning on published tests where the
// lens's basis says so.
//
// Parametric lens model. Every preset is just a LensSpec; the lens editor
// edits the same fields, and both the renderer and the stylised 3D lens
// graphic are driven from it.

export type LensKind = 'spherical' | 'anamorphic' | 'fisheye'

export interface LensSpec {
  id: string
  name: string
  maker: string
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
  /** the real lens's length and front diameter, mm, and its kind of housing (3D model) */
  size?: [number, number]
  housing?: LensHousing
  /** distortion at the long end of a zoom, when it differs from the wide end */
  distortionTele?: number
  /** which numbers are published or measured; the rest are estimates */
  basis?: string
  /** made-up lens of an earlier version: kept so old projects look the same, not offered */
  legacy?: boolean
}

export type LensHousing = 'drone' | 'gimbal' | 'action' | 'cine' | 'cinezoom' | 'photo' | 'tiltshift' | 'm42' | 'broadcast'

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
  // --- Drones and action cameras ------------------------------------------
  { ...SPHERICAL_BASE, id: 'dji-mavic3-24', name: 'DJI Mavic 3 · 24 mm f/2.8', maker: 'DJI', focalMin: 12.3, focalMax: 12.3, tStopMin: 2.8, tStopMax: 11, minFocus: 1, housing: 'drone', barrel: 'black', irisBlades: 7, bladeCurvature: 0.6, sharpness: 0.88, edgeSoftness: 0.06, distortion: 0.03, vignette: 0.2, coverage: 22, coatingColor: '#ff8f4d', accent: '#c9c9c9', basis: 'Focal length and stops are published figures. Character is an estimate. The camera corrects its distortion, so little is left.' },
  { ...SPHERICAL_BASE, id: 'dji-mavic3-70', name: 'DJI Mavic 3 Pro · 70 mm f/2.8', maker: 'DJI', focalMin: 19.4, focalMax: 19.4, tStopMin: 2.8, tStopMax: 2.8, minFocus: 3, housing: 'drone', irisBlades: 0, bladeCurvature: 1, sharpness: 0.82, edgeSoftness: 0.08, distortion: 0, vignette: 0.2, coverage: 12, accent: '#c9c9c9', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'dji-mavic3-166', name: 'DJI Mavic 3 Pro · 166 mm f/3.4', maker: 'DJI', focalMin: 30.7, focalMax: 30.7, tStopMin: 3.4, tStopMax: 3.4, minFocus: 3, housing: 'drone', irisBlades: 0, bladeCurvature: 1, sharpness: 0.72, edgeSoftness: 0.12, distortion: 0, vignette: 0.25, coverage: 8, accent: '#c9c9c9', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'dji-dl-18', name: 'DJI DL 18 mm f/2.8 ASPH', maker: 'DJI', focalMin: 18, focalMax: 18, tStopMin: 2.8, tStopMax: 16, minFocus: 0.35, housing: 'gimbal', irisBlades: 9, bladeCurvature: 0.7, sharpness: 0.9, distortion: 0.05, vignette: 0.3, chromaticAberration: 0.08, ghostCount: 5, ghostIntensity: 0.25, flareIntensity: 0.5, coverage: 43.3, coatingColor: '#62c8ff', accent: '#d8d8d8', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'dji-dl-24', name: 'DJI DL 24 mm f/2.8 ASPH', maker: 'DJI', focalMin: 24, focalMax: 24, tStopMin: 2.8, tStopMax: 16, minFocus: 0.35, housing: 'gimbal', irisBlades: 9, bladeCurvature: 0.7, sharpness: 0.9, distortion: 0.04, vignette: 0.3, chromaticAberration: 0.08, ghostCount: 5, ghostIntensity: 0.25, flareIntensity: 0.5, coverage: 43.3, coatingColor: '#62c8ff', accent: '#d8d8d8', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'dji-dl-35', name: 'DJI DL 35 mm f/2.8 ASPH', maker: 'DJI', focalMin: 35, focalMax: 35, tStopMin: 2.8, tStopMax: 16, minFocus: 0.35, housing: 'gimbal', irisBlades: 9, bladeCurvature: 0.7, sharpness: 0.9, distortion: 0.02, vignette: 0.3, chromaticAberration: 0.08, ghostCount: 5, ghostIntensity: 0.25, flareIntensity: 0.5, coverage: 43.3, coatingColor: '#62c8ff', accent: '#d8d8d8', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'dji-dl-50', name: 'DJI DL 50 mm f/2.8 ASPH', maker: 'DJI', focalMin: 50, focalMax: 50, tStopMin: 2.8, tStopMax: 16, minFocus: 0.45, housing: 'gimbal', irisBlades: 9, bladeCurvature: 0.7, sharpness: 0.9, distortion: 0, vignette: 0.3, chromaticAberration: 0.08, ghostCount: 5, ghostIntensity: 0.25, flareIntensity: 0.5, coverage: 43.3, coatingColor: '#62c8ff', accent: '#d8d8d8', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'dji-mini2-24', name: 'DJI Mini 2 · 24 mm f/2.8', maker: 'DJI', focalMin: 4.49, focalMax: 4.49, tStopMin: 2.8, tStopMax: 2.8, minFocus: 1, housing: 'drone', irisBlades: 0, bladeCurvature: 1, sharpness: 0.68, edgeSoftness: 0.08, distortion: 0.05, chromaticAberration: 0.2, vignette: 0.3, flareIntensity: 0.8, coverage: 7.8, coatingColor: '#62ff9c', accent: '#9aa0a6', barrel: 'silver', basis: 'Focal length and stops are published figures. Character is an estimate. The camera corrects its distortion, so little is left.' },
  { ...SPHERICAL_BASE, kind: 'fisheye', id: 'gopro-hero11-wide', name: 'GoPro HERO11 · Wide f/2.5', maker: 'GoPro', focalMin: 2.71, focalMax: 2.71, tStopMin: 2.5, tStopMax: 2.5, housing: 'action', irisBlades: 0, sharpness: 0.72, edgeSoftness: 0.03, distortion: 3, chromaticAberration: 0.35, vignette: 0.3, flareIntensity: 0.9, ghostCount: 3, coverage: 8.5, coatingColor: '#c86bff', minFocus: 0.3, accent: '#3c3c40', barrel: 'black', basis: 'Focal length and stop read from HERO11 files. The bend is about half of what Lensfun measured on a HERO10: more would leave the centre too soft.' },
  { ...SPHERICAL_BASE, kind: 'fisheye', id: 'dji-osmo-action-wide', name: 'DJI Osmo Action · 145° f/2.8', maker: 'DJI', focalMin: 2.66, focalMax: 2.66, tStopMin: 2.8, tStopMax: 2.8, housing: 'action', irisBlades: 0, sharpness: 0.68, edgeSoftness: 0.03, distortion: 3, chromaticAberration: 0.4, vignette: 0.35, flareIntensity: 0.9, ghostCount: 3, coverage: 7.8, coatingColor: '#c86bff', minFocus: 0.3, accent: '#3c3c40', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  // --- Photo lenses -------------------------------------------------------
  { ...SPHERICAL_BASE, id: 'sony-fe-24-70-gm2', name: 'Sony FE 24-70 mm f/2.8 GM II', maker: 'Sony', focalMin: 24, focalMax: 70, tStopMin: 2.8, tStopMax: 22, minFocus: 0.21, housing: 'photo', irisBlades: 11, bladeCurvature: 0.95, sharpness: 0.93, edgeSoftness: 0.1, distortion: 0.39, distortionTele: -0.2, chromaticAberration: 0.08, vignette: 0.35, ghostCount: 5, ghostIntensity: 0.2, flareIntensity: 0.65, coverage: 43.3, size: [119.9, 87.8], coatingColor: '#8f7bff', accent: '#e06a1c', barrel: 'black', basis: 'Distortion and colour fringing measured by the Lensfun project. Flare raised because testers call it a weak point; its look and sharpness are estimates.' },
  { ...SPHERICAL_BASE, id: 'canon-rf-24-105', name: 'Canon RF 24-105 mm f/4L IS USM', maker: 'Canon', focalMin: 24, focalMax: 105, tStopMin: 4, tStopMax: 22, minFocus: 0.45, housing: 'photo', irisBlades: 9, bladeCurvature: 0.9, sharpness: 0.86, edgeSoftness: 0.18, distortion: 0.07, distortionTele: -0.4, chromaticAberration: 0.07, flareIntensity: 0.75, vignette: 0.35, ghostCount: 6, coverage: 43.3, size: [107.3, 83.5], coatingColor: '#ffa24d', accent: '#d0242b', barrel: 'black', basis: 'Distortion and colour fringing measured by the Lensfun project. Flare raised because testers call it a weak point; its look and sharpness are estimates.' },
  { ...SPHERICAL_BASE, id: 'helios-44', name: 'Helios 44 58 mm f/2', maker: 'KMZ', focalMin: 58, focalMax: 58, tStopMin: 2.1, tStopMax: 16, minFocus: 0.5, housing: 'm42', irisBlades: 8, bladeCurvature: 0.7, catEye: 0.9, bokehEdge: 0.7, onionRings: 0, sharpness: 0.5, edgeSoftness: 0.6, distortion: -0.15, vignette: 0.7, contrast: -0.25, halation: 0.25, flareIntensity: 1.1, ghostCount: 5, coating: 'single', coatingColor: '#6fa8ff', veilingGlare: 0.5, starburst: 0.6, coverage: 43.3, accent: '#c0c0c0', barrel: 'silver', basis: 'Distortion and corner darkening measured by the Lensfun project. Flare and sharpness are estimates.' },
  { ...SPHERICAL_BASE, id: 'canon-ts-17', name: 'Canon TS-E 17 mm f/4L', maker: 'Canon', focalMin: 17, focalMax: 17, tStopMin: 4, tStopMax: 22, minFocus: 0.25, breathing: 0.06, irisBlades: 8, bladeCurvature: 0.5, sharpness: 0.92, edgeSoftness: 0.12, distortion: 0.05, chromaticAberration: 0.15, vignette: 0.22, tiltMax: 6.5, shiftMax: 12, size: [106.9, 88.9], basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.', housing: 'tiltshift', coatingColor: '#62ff9c', coverage: 67, accent: '#d0242b', barrel: 'black' },
  { ...SPHERICAL_BASE, id: 'canon-ts-24', name: 'Canon TS-E 24 mm f/3.5L II', maker: 'Canon', focalMin: 24, focalMax: 24, tStopMin: 3.5, tStopMax: 22, minFocus: 0.21, breathing: 0.06, irisBlades: 8, bladeCurvature: 0.5, sharpness: 0.92, edgeSoftness: 0.12, distortion: 0.03, chromaticAberration: 0.12, vignette: 0.22, tiltMax: 8.5, shiftMax: 12, size: [106.9, 88.5], basis: 'Close focus, stops and size are the maker\'s figures. Colour fringing measured by the Lensfun project. The rest is an estimate.', housing: 'tiltshift', coatingColor: '#62ff9c', coverage: 67, accent: '#d0242b', barrel: 'black' },
  { ...SPHERICAL_BASE, id: 'canon-ts-45', name: 'Canon TS-E 45 mm f/2.8', maker: 'Canon', focalMin: 45, focalMax: 45, tStopMin: 2.8, tStopMax: 22, minFocus: 0.4, breathing: 0.06, irisBlades: 8, bladeCurvature: 0.5, sharpness: 0.92, edgeSoftness: 0.12, distortion: 0.13, chromaticAberration: 0.15, vignette: 0.22, tiltMax: 8, shiftMax: 11, size: [90.1, 81], basis: 'Distortion measured by the Lensfun project. Flare and sharpness are estimates.', housing: 'tiltshift', coatingColor: '#62ff9c', coverage: 67, accent: '#d0242b', barrel: 'black' },
  { ...SPHERICAL_BASE, id: 'canon-ts-90', name: 'Canon TS-E 90 mm f/2.8', maker: 'Canon', focalMin: 90, focalMax: 90, tStopMin: 2.8, tStopMax: 22, minFocus: 0.5, breathing: 0.06, irisBlades: 8, bladeCurvature: 0.5, sharpness: 0.92, edgeSoftness: 0.12, distortion: -0.04, chromaticAberration: 0.15, vignette: 0.22, tiltMax: 8, shiftMax: 11, size: [88, 73.6], basis: 'Distortion measured by the Lensfun project. Flare and sharpness are estimates.', housing: 'tiltshift', coatingColor: '#62ff9c', coverage: 67, accent: '#d0242b', barrel: 'black' },
  { ...SPHERICAL_BASE, id: 'canon-ts-135', name: 'Canon TS-E 135 mm f/4L Macro', maker: 'Canon', focalMin: 135, focalMax: 135, tStopMin: 4, tStopMax: 45, minFocus: 0.49, breathing: 0.06, irisBlades: 9, bladeCurvature: 0.5, sharpness: 0.92, edgeSoftness: 0.12, distortion: 0, chromaticAberration: 0.15, vignette: 0.22, tiltMax: 10, shiftMax: 12, size: [139.1, 88.5], basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.', housing: 'tiltshift', coatingColor: '#62ff9c', coverage: 67, accent: '#d0242b', barrel: 'black' },
  // --- Cinema primes ------------------------------------------------------
  { ...SPHERICAL_BASE, id: 'zeiss-mp-18', name: 'ARRI/ZEISS Master Prime 18 mm', maker: 'ARRI/ZEISS', focalMin: 18, focalMax: 18, tStopMin: 1.3, minFocus: 0.35, housing: 'cine', irisBlades: 15, bladeCurvature: 0.95, sharpness: 0.95, edgeSoftness: 0.08, distortion: 0.06, chromaticAberration: 0.05, vignette: 0.12, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coverage: 33, size: [153, 114], coatingColor: '#b47bff', accent: '#e8c840', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Low flare and even corners as reviews describe; the amounts are estimates.' },
  { ...SPHERICAL_BASE, id: 'zeiss-mp-35', name: 'ARRI/ZEISS Master Prime 35 mm', maker: 'ARRI/ZEISS', focalMin: 35, focalMax: 35, tStopMin: 1.3, minFocus: 0.35, housing: 'cine', irisBlades: 15, bladeCurvature: 0.95, sharpness: 0.95, edgeSoftness: 0.08, distortion: 0.02, chromaticAberration: 0.05, vignette: 0.12, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coverage: 33, size: [153, 114], coatingColor: '#b47bff', accent: '#e8c840', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Low flare and even corners as reviews describe; the amounts are estimates.' },
  { ...SPHERICAL_BASE, id: 'zeiss-mp-50', name: 'ARRI/ZEISS Master Prime 50 mm', maker: 'ARRI/ZEISS', focalMin: 50, focalMax: 50, tStopMin: 1.3, minFocus: 0.5, housing: 'cine', irisBlades: 15, bladeCurvature: 0.95, sharpness: 0.95, edgeSoftness: 0.08, distortion: 0, chromaticAberration: 0.05, vignette: 0.12, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coverage: 33, size: [153, 114], coatingColor: '#b47bff', accent: '#e8c840', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Low flare and even corners as reviews describe; the amounts are estimates.' },
  { ...SPHERICAL_BASE, id: 'zeiss-mp-100', name: 'ARRI/ZEISS Master Prime 100 mm', maker: 'ARRI/ZEISS', focalMin: 100, focalMax: 100, tStopMin: 1.3, minFocus: 1, housing: 'cine', irisBlades: 15, bladeCurvature: 0.95, sharpness: 0.95, edgeSoftness: 0.08, distortion: -0.01, chromaticAberration: 0.05, vignette: 0.12, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coverage: 33, size: [153, 114], coatingColor: '#b47bff', accent: '#e8c840', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Low flare and even corners as reviews describe; the amounts are estimates.' },
  { ...SPHERICAL_BASE, id: 'zeiss-super-speed-25', name: 'ZEISS Super Speed 25 mm T1.3', maker: 'ZEISS', focalMin: 25, focalMax: 25, tStopMin: 1.3, tStopMax: 16, minFocus: 0.25, housing: 'cine', irisBlades: 7, bladeCurvature: 0.3, sharpness: 0.55, edgeSoftness: 0.45, contrast: -0.3, halation: 0.3, chromaticAberration: 0.35, vignette: 0.5, flareIntensity: 1.3, ghostCount: 9, ghostIntensity: 0.6, veilingGlare: 0.5, coverage: 31.1, size: [82, 80], coatingColor: '#ffb04d', starburst: 0.5, accent: '#4aa3e0', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  // --- Cinema and broadcast zooms -----------------------------------------
  { ...SPHERICAL_BASE, id: 'fujinon-25-300', name: 'Fujinon Cabrio 25-300 mm T3.5', maker: 'Fujifilm', focalMin: 25, focalMax: 300, tStopMin: 3.5, tStopMax: 22, minFocus: 1.2, housing: 'cinezoom', breathing: 0.1, irisBlades: 9, sharpness: 0.88, distortion: 0.08, distortionTele: -0.06, chromaticAberration: 0.15, ghostCount: 10, ghostIntensity: 0.3, coverage: 31.5, size: [401, 136], coatingColor: '#5cff9d', accent: '#2fae5f', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'angenieux-24-290', name: 'Angénieux Optimo 24-290 mm T2.8', maker: 'Angénieux', focalMin: 24, focalMax: 290, tStopMin: 2.8, minFocus: 1.22, housing: 'cinezoom', irisBlades: 9, sharpness: 0.86, distortion: 0.1, distortionTele: -0.05, ghostCount: 9, coverage: 30, size: [440, 162], coatingColor: '#ffa24d', accent: '#d8b04a', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'angenieux-12-120', name: 'Angénieux 12-120 mm f/2.2', maker: 'Angénieux', focalMin: 12, focalMax: 120, tStopMin: 2.5, tStopMax: 22, minFocus: 1.5, housing: 'm42', breathing: 0.45, irisBlades: 6, bladeCurvature: 0.2, catEye: 0.5, sharpness: 0.5, edgeSoftness: 0.55, distortion: 0.2, chromaticAberration: 0.5, vignette: 0.45, contrast: -0.35, halation: 0.2, flareIntensity: 1.3, ghostCount: 9, ghostIntensity: 0.6, veilingGlare: 0.6, coating: 'single', coatingColor: '#ffb45e', starburst: 0.4, coverage: 14.5, size: [205, 80], accent: '#c9a25a', barrel: 'silver', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  { ...SPHERICAL_BASE, id: 'canon-j14', name: 'Canon J14x8.5 ENG 8.5-119 mm', maker: 'Canon', focalMin: 8.5, focalMax: 119, tStopMin: 1.9, tStopMax: 16, minFocus: 0.8, housing: 'broadcast', breathing: 0.3, irisBlades: 6, bladeCurvature: 0.15, sharpness: 0.68, edgeSoftness: 0.35, distortion: 0.3, distortionTele: -0.1, chromaticAberration: 0.55, vignette: 0.3, contrast: -0.1, flareIntensity: 1.1, ghostCount: 10, ghostIntensity: 0.45, veilingGlare: 0.5, coatingColor: '#a27bff', coverage: 11, size: [190, 90], accent: '#d0242b', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  // --- Anamorphic ---------------------------------------------------------
  { ...ANA_BASE, id: 'panavision-c40', name: 'Panavision C Series 40 mm T2.8', maker: 'Panavision', focalMin: 40, focalMax: 40, tStopMin: 2.8, minFocus: 0.76, housing: 'cine', sharpness: 0.55, edgeSoftness: 0.55, mumps: 0.5, distortion: 0.3, contrast: -0.15, streakIntensity: 1.5, streakColor: '#3f7bff', coatingColor: '#4a7dff', size: [117, 95], coverage: 31.1, accent: '#4a7dff', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.' },
  { ...ANA_BASE, id: 'panavision-c75', name: 'Panavision C Series 75 mm T2.5', maker: 'Panavision', focalMin: 75, focalMax: 75, tStopMin: 2.5, minFocus: 1.37, housing: 'cine', sharpness: 0.6, edgeSoftness: 0.45, mumps: 0.4, streakIntensity: 1.4, streakColor: '#3f7bff', coatingColor: '#4a7dff', size: [142, 84], coverage: 31.1, accent: '#4a7dff', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.' },
  { ...ANA_BASE, id: 'zeiss-ma-50', name: 'ARRI/ZEISS Master Anamorphic 50 mm', maker: 'ARRI/ZEISS', focalMin: 50, focalMax: 50, tStopMin: 1.9, minFocus: 0.75, housing: 'cine', irisBlades: 15, bladeCurvature: 0.95, sharpness: 0.9, edgeSoftness: 0.12, mumps: 0.05, distortion: 0.05, chromaticAberration: 0.08, contrast: 0.1, streakIntensity: 0.55, streakColor: '#7aa7ff', ghostIntensity: 0.25, flareIntensity: 0.6, coatingColor: '#9a7bff', size: [183, 95], coverage: 31.1, accent: '#e8c840', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.' },
  { ...ANA_BASE, id: 'cooke-ana-40', name: 'Cooke Anamorphic/i FF+ 40 mm T2.3', maker: 'Cooke', focalMin: 40, focalMax: 40, squeeze: 1.8, tStopMin: 2.3, minFocus: 0.9, housing: 'cine', irisBlades: 11, sharpness: 0.72, edgeSoftness: 0.3, mumps: 0.2, distortion: 0.18, streakIntensity: 0.9, streakColor: '#8fb4ff', coatingColor: '#ffb46a', halation: 0.15, size: [212, 136], coverage: 46.3, accent: '#e0872a', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.' },
  { ...ANA_BASE, id: 'atlas-mercury-42', name: 'Atlas Mercury 42 mm T2.2', maker: 'Atlas', focalMin: 42, focalMax: 42, squeeze: 1.5, tStopMin: 2.2, minFocus: 0.56, housing: 'cine', irisBlades: 14, bladeCurvature: 0.95, sharpness: 0.7, edgeSoftness: 0.35, mumps: 0.25, distortion: 0.2, streakIntensity: 1.1, streakColor: '#6aa0ff', size: [112, 95], coverage: 44.7, accent: '#d23a3a', barrel: 'black', basis: 'Close focus, stops and size are the maker\'s figures. Character is an estimate.' },
  { ...ANA_BASE, id: 'panavision-alz11', name: 'Panavision Primo ALZ11 48-550 mm T4.5', maker: 'Panavision', focalMin: 48, focalMax: 550, tStopMin: 4.5, minFocus: 1.5, housing: 'cinezoom', breathing: 0.2, sharpness: 0.6, streakIntensity: 1.1, size: [500, 165], coverage: 31.1, accent: '#4a7dff', barrel: 'black', basis: 'Focal length and stops are published figures. Character is an estimate.' },
  // --- Typical of their kind, not one model --------------------------------
  { ...SPHERICAL_BASE, id: 'toy-fixed', name: 'Toy Drone Fixed-Focus 2mm', maker: 'Generic', focalMin: 2.1, focalMax: 2.1, tStopMin: 2.4, tStopMax: 2.4, minFocus: 0.5, irisBlades: 0, bladeCurvature: 1, sharpness: 0.3, edgeSoftness: 0.85, distortion: 0.55, chromaticAberration: 0.9, vignette: 0.55, contrast: -0.35, halation: 0.15, flareIntensity: 1.4, ghostCount: 6, ghostIntensity: 0.7, veilingGlare: 0.7, coatingColor: '#9cff6a', starburst: 0.1, coating: 'single', accent: '#ff4d6d', barrel: 'white' },
  { ...SPHERICAL_BASE, id: 'camcorder-zoom', name: 'Camcorder Zoom 4.5-54', maker: 'Generic', focalMin: 4.5, focalMax: 54, tStopMin: 1.8, tStopMax: 11, minFocus: 0.8, breathing: 0.3, irisBlades: 4, bladeCurvature: 0, sharpness: 0.45, edgeSoftness: 0.6, distortion: 0.35, chromaticAberration: 0.6, vignette: 0.4, contrast: -0.2, flareIntensity: 1.25, ghostCount: 6, ghostIntensity: 0.55, veilingGlare: 0.6, coatingColor: '#9cff6a', starburst: 0.2, coating: 'single', coverage: 6.2, accent: '#7a7a7a', barrel: 'black' },
  { ...ANA_BASE, id: 'ana-1-33', name: 'Drone 1.33x Adapter', maker: 'Generic', focalMin: 12.3, focalMax: 12.3, squeeze: 1.33, tStopMin: 2.8, tStopMax: 11, irisBlades: 7, sharpness: 0.7, streakIntensity: 0.9, streakColor: '#5b8cff', accent: '#f0a000' },
  { ...ANA_BASE, id: 'ana-vintage-gold', name: 'Golden Era 2x 50mm', maker: 'Generic', focalMin: 50, focalMax: 50, tStopMin: 2.8, irisBlades: 11, sharpness: 0.45, edgeSoftness: 0.7, contrast: -0.4, halation: 0.35, chromaticAberration: 0.5, vignette: 0.6, veilingGlare: 0.6, streakColor: '#ffcf6a', coatingColor: '#ffcf6a', onionRings: 0.3, accent: '#c9a25a', barrel: 'bronze' },
  { ...ANA_BASE, id: 'ana-orion-1-8', name: 'Amber 1.8x Anamorphic 32mm', maker: 'Generic', focalMin: 32, focalMax: 32, squeeze: 1.8, tStopMin: 2, streakColor: '#ffa83c', coatingColor: '#ff9a3c', streakIntensity: 1.3, halation: 0.2, accent: '#ff8c1a', barrel: 'black' },
  // === earlier made-up lenses ==============================================
  // --- Drone & action -----------------------------------------------------
  { legacy: true, ...SPHERICAL_BASE, id: 'budget-wide', name: 'Budget Drone Wide 3.4mm', maker: 'Generic', focalMin: 3.4, focalMax: 3.4, tStopMin: 2.2, tStopMax: 2.2, minFocus: 0.8, irisBlades: 0, bladeCurvature: 1, sharpness: 0.5, edgeSoftness: 0.6, distortion: 0.3, chromaticAberration: 0.6, vignette: 0.4, contrast: -0.15, flareIntensity: 1.1, ghostCount: 5, ghostIntensity: 0.5, veilingGlare: 0.45, coatingColor: '#c86bff', starburst: 0.1, accent: '#7a7a7a', barrel: 'black' },
  { legacy: true, ...SPHERICAL_BASE, id: 'drone-24', name: 'Drone 24mm-eq Fixed', maker: 'Aerial', focalMin: 6.7, focalMax: 6.7, tStopMin: 1.8, tStopMax: 11, irisBlades: 0, bladeCurvature: 1, sharpness: 0.75, edgeSoftness: 0.3, chromaticAberration: 0.25, vignette: 0.3, distortion: 0.12, flareIntensity: 0.8, ghostCount: 4, coatingColor: '#62ff9c', starburst: 0.15, accent: '#9aa0a6', barrel: 'silver' },
  { legacy: true, ...SPHERICAL_BASE, id: 'drone-43-24', name: 'Pro Drone 4/3 12mm', maker: 'Aerial', focalMin: 12.3, focalMax: 12.3, tStopMin: 2.8, tStopMax: 11, irisBlades: 7, bladeCurvature: 0.6, sharpness: 0.88, distortion: 0.06, coatingColor: '#ff8f4d', accent: '#f0a000' },
  { legacy: true, ...SPHERICAL_BASE, id: 'drone-tele', name: 'Drone Tele 70mm-eq', maker: 'Aerial', focalMin: 19, focalMax: 19, tStopMin: 2.8, tStopMax: 8, irisBlades: 7, bladeCurvature: 0.5, sharpness: 0.8, edgeSoftness: 0.2, accent: '#f0a000' },
  { legacy: true, ...SPHERICAL_BASE, kind: 'fisheye', id: 'fpv-wide', name: 'FPV Action Ultra-Wide', maker: 'Aerial', focalMin: 2.7, focalMax: 2.7, tStopMin: 2.5, tStopMax: 2.5, irisBlades: 0, sharpness: 0.7, edgeSoftness: 0.5, distortion: 0.85, chromaticAberration: 0.45, vignette: 0.35, flareIntensity: 0.9, ghostCount: 3, coatingColor: '#c86bff', minFocus: 0.1, accent: '#3cb4ff' },
  // --- Cinema primes ------------------------------------------------------
  { legacy: true, ...SPHERICAL_BASE, id: 'master-18', name: 'Master Prime 18mm', maker: 'Zenith', focalMin: 18, focalMax: 18, tStopMin: 1.3, sharpness: 0.95, distortion: 0.08, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff', accent: '#e8e8e8' },
  { legacy: true, ...SPHERICAL_BASE, id: 'master-35', name: 'Master Prime 35mm', maker: 'Zenith', focalMin: 35, focalMax: 35, tStopMin: 1.3, sharpness: 0.95, distortion: 0.02, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff' },
  { legacy: true, ...SPHERICAL_BASE, id: 'master-50', name: 'Master Prime 50mm', maker: 'Zenith', focalMin: 50, focalMax: 50, tStopMin: 1.3, sharpness: 0.95, distortion: 0, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff' },
  { legacy: true, ...SPHERICAL_BASE, id: 'master-100', name: 'Master Prime 100mm', maker: 'Zenith', focalMin: 100, focalMax: 100, tStopMin: 1.3, sharpness: 0.95, distortion: -0.02, ghostCount: 3, ghostIntensity: 0.15, flareIntensity: 0.35, coatingColor: '#b47bff' },
  { legacy: true, ...SPHERICAL_BASE, id: 'super-speed-25', name: 'Vintage Super Speed 25mm', maker: 'Kestrel', focalMin: 25, focalMax: 25, tStopMin: 1.3, irisBlades: 6, bladeCurvature: 0.2, sharpness: 0.55, edgeSoftness: 0.45, contrast: -0.35, halation: 0.3, chromaticAberration: 0.35, vignette: 0.5, flareIntensity: 1.3, ghostCount: 9, ghostIntensity: 0.65, veilingGlare: 0.55, coatingColor: '#ffb04d', starburst: 0.5, accent: '#c9a25a', barrel: 'bronze' },
  { legacy: true, ...SPHERICAL_BASE, id: 'helios-58', name: 'Swirl 58mm f/2', maker: 'Volga', focalMin: 58, focalMax: 58, tStopMin: 2.1, irisBlades: 8, bladeCurvature: 0.3, catEye: 0.9, bokehEdge: 0.7, onionRings: 0.2, sharpness: 0.5, edgeSoftness: 0.6, contrast: -0.25, halation: 0.25, flareIntensity: 1.1, ghostCount: 5, coatingColor: '#ff7a3c', veilingGlare: 0.5, starburst: 0.6, accent: '#c0c0c0', barrel: 'silver' },
  // --- Tilt-shift ---------------------------------------------------------
  // Perspective-control lenses: a large image circle lets the frame shift
  // (rise/fall keeps verticals straight), and tilting the optics swings the
  // plane of focus (Scheimpflug). Reverse tilt on an aerial gives the
  // "miniature" look. Shift and tilt rotate together with the TS rotation.
  { legacy: true, ...SPHERICAL_BASE, id: 'ts-17', name: 'Tilt-Shift 17mm', maker: 'Lumen', focalMin: 17, focalMax: 17, tStopMin: 4.2, tStopMax: 22, minFocus: 0.25, breathing: 0.05, irisBlades: 8, bladeCurvature: 0.4, sharpness: 0.9, edgeSoftness: 0.15, distortion: 0.05, chromaticAberration: 0.25, vignette: 0.3, flareIntensity: 0.7, ghostCount: 5, coatingColor: '#62ff9c', coverage: 67, tiltMax: 6.5, shiftMax: 12, accent: '#e03131' },
  { legacy: true, ...SPHERICAL_BASE, id: 'ts-24', name: 'Tilt-Shift 24mm', maker: 'Lumen', focalMin: 24, focalMax: 24, tStopMin: 3.6, tStopMax: 22, minFocus: 0.21, breathing: 0.05, irisBlades: 8, bladeCurvature: 0.4, sharpness: 0.92, edgeSoftness: 0.12, distortion: 0.03, chromaticAberration: 0.2, vignette: 0.25, coatingColor: '#62ff9c', coverage: 67, tiltMax: 8.5, shiftMax: 12, accent: '#e03131' },
  { legacy: true, ...SPHERICAL_BASE, id: 'ts-45', name: 'Tilt-Shift 45mm', maker: 'Lumen', focalMin: 45, focalMax: 45, tStopMin: 2.9, tStopMax: 22, minFocus: 0.4, breathing: 0.06, irisBlades: 8, bladeCurvature: 0.5, sharpness: 0.9, edgeSoftness: 0.1, distortion: 0, chromaticAberration: 0.15, vignette: 0.2, coatingColor: '#62ff9c', coverage: 67, tiltMax: 8, shiftMax: 11, accent: '#e03131' },
  { legacy: true, ...SPHERICAL_BASE, id: 'ts-90', name: 'Tilt-Shift 90mm', maker: 'Lumen', focalMin: 90, focalMax: 90, tStopMin: 2.9, tStopMax: 32, minFocus: 0.39, breathing: 0.08, irisBlades: 9, bladeCurvature: 0.6, sharpness: 0.92, edgeSoftness: 0.08, distortion: -0.01, chromaticAberration: 0.1, vignette: 0.15, coatingColor: '#62ff9c', coverage: 67, tiltMax: 10, shiftMax: 12, accent: '#e03131' },
  { legacy: true, ...SPHERICAL_BASE, id: 'ts-135', name: 'Tilt-Shift 135mm Macro', maker: 'Lumen', focalMin: 135, focalMax: 135, tStopMin: 4.1, tStopMax: 32, minFocus: 0.49, breathing: 0.1, irisBlades: 9, bladeCurvature: 0.7, sharpness: 0.95, edgeSoftness: 0.05, distortion: 0, chromaticAberration: 0.08, vignette: 0.1, coatingColor: '#62ff9c', coverage: 67, tiltMax: 10, shiftMax: 12, accent: '#e03131' },
  // --- Cinema zooms -------------------------------------------------------
  { legacy: true, ...SPHERICAL_BASE, id: 'heli-zoom', name: 'Heli Cine Zoom 25-300', maker: 'Fujiwara', focalMin: 25, focalMax: 300, tStopMin: 3.5, tStopMax: 22, minFocus: 1.2, breathing: 0.1, irisBlades: 9, sharpness: 0.85, distortion: 0.04, chromaticAberration: 0.2, ghostCount: 10, ghostIntensity: 0.3, coatingColor: '#5cff9d', accent: '#e8e8e8', barrel: 'white' },
  { legacy: true, ...SPHERICAL_BASE, id: 'optimo-24-290', name: 'Studio Zoom 24-290', maker: 'Oriel', focalMin: 24, focalMax: 290, tStopMin: 2.8, minFocus: 1.2, irisBlades: 9, sharpness: 0.88, ghostCount: 9, coatingColor: '#ffa24d', accent: '#e8e8e8', barrel: 'white' },
  // --- period zooms for the historical bodies ---
  // 16 mm reportage zoom (1960s-70s news/doc): 10x, single-coated, soft wide open,
  // heavy breathing, warm veiling flare
  { legacy: true, ...SPHERICAL_BASE, id: 'vintage-16-zoom', name: '16mm Reporter Zoom 12-120', maker: 'Angelot', focalMin: 12, focalMax: 120, tStopMin: 2.5, tStopMax: 22, minFocus: 1.5, breathing: 0.45, irisBlades: 6, bladeCurvature: 0.2, catEye: 0.5, sharpness: 0.5, edgeSoftness: 0.55, distortion: 0.2, chromaticAberration: 0.5, vignette: 0.45, contrast: -0.35, halation: 0.2, flareIntensity: 1.3, ghostCount: 9, ghostIntensity: 0.6, veilingGlare: 0.75, coatingColor: '#ffb04d', starburst: 0.35, coating: 'single', coverage: 13, accent: '#c0c0c0', barrel: 'black' },
  // 2/3" broadcast ENG servo zoom (1990s news helicopters): 14x, fast at the
  // wide end, strong lateral CA and barrel distortion wide, purple-blue ghosts
  { legacy: true, ...SPHERICAL_BASE, id: 'eng-servo-zoom', name: 'ENG Servo Zoom 8.5-119', maker: 'Fujiwara', focalMin: 8.5, focalMax: 119, tStopMin: 1.9, tStopMax: 16, minFocus: 0.9, breathing: 0.3, irisBlades: 6, bladeCurvature: 0.15, sharpness: 0.68, edgeSoftness: 0.35, distortion: 0.3, chromaticAberration: 0.55, vignette: 0.3, contrast: -0.1, flareIntensity: 1.1, ghostCount: 10, ghostIntensity: 0.45, veilingGlare: 0.5, coatingColor: '#8c7cff', starburst: 0.3, coating: 'multi', coverage: 11.5, accent: '#2b2b2b', barrel: 'black' },
  // consumer camcorder 12x zoom (1/3" CCD): two-blade diamond iris, soft corners
  { legacy: true, ...SPHERICAL_BASE, id: 'drone-zoom', name: 'Drone Gimbal Zoom 24-105', maker: 'Aerial', focalMin: 24, focalMax: 105, tStopMin: 4, tStopMax: 16, irisBlades: 7, bladeCurvature: 0.4, sharpness: 0.8, accent: '#f0a000' },
  // --- Anamorphic ---------------------------------------------------------
  { legacy: true, ...ANA_BASE, id: 'ana-c40', name: 'Classic 2x C-Series 40mm', maker: 'Pantheon', focalMin: 40, focalMax: 40, tStopMin: 2.8, sharpness: 0.55, edgeSoftness: 0.55, mumps: 0.5, distortion: 0.3, contrast: -0.15, streakIntensity: 1.5, streakColor: '#3f7bff', coatingColor: '#4a7dff' },
  { legacy: true, ...ANA_BASE, id: 'ana-c75', name: 'Classic 2x C-Series 75mm', maker: 'Pantheon', focalMin: 75, focalMax: 75, tStopMin: 2.5, sharpness: 0.6, edgeSoftness: 0.45, mumps: 0.4, streakIntensity: 1.4, streakColor: '#3f7bff' },
  { legacy: true, ...ANA_BASE, id: 'ana-master-50', name: 'Master Anamorphic 2x 50mm', maker: 'Zenith', focalMin: 50, focalMax: 50, tStopMin: 1.9, sharpness: 0.9, edgeSoftness: 0.15, mumps: 0.1, distortion: 0.08, chromaticAberration: 0.1, contrast: 0.1, streakIntensity: 0.55, streakColor: '#7aa7ff', ghostIntensity: 0.25, flareIntensity: 0.6, coatingColor: '#9a7bff', accent: '#e8e8e8' },
  { legacy: true, ...ANA_BASE, id: 'ana-1-5', name: 'Hawk-Eye 1.5x 45mm', maker: 'Vantage', focalMin: 45, focalMax: 45, squeeze: 1.5, tStopMin: 2.2, streakColor: '#6aa0ff', mumps: 0.25, accent: '#2fa8ff', barrel: 'black' },
  { legacy: true, ...ANA_BASE, id: 'ana-zoom', name: 'Anamorphic Zoom 2x 48-550', maker: 'Pantheon', focalMin: 48, focalMax: 550, tStopMin: 4.5, minFocus: 1.5, breathing: 0.2, sharpness: 0.6, streakIntensity: 1.1 },
]

export function getLens(id: string, custom: LensSpec[]): LensSpec {
  return custom.find(l => l.id === id) ?? LENS_PRESETS.find(l => l.id === id) ?? LENS_PRESETS[0]
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

/** distortion at this focal length (a zoom usually turns from barrel to pincushion) */
export function lensDistortion(l: LensSpec, focal: number): number {
  if (l.distortionTele == null || l.focalMax <= l.focalMin) return l.distortion
  const t = Math.log(Math.max(l.focalMin, Math.min(l.focalMax, focal)) / l.focalMin) / Math.log(l.focalMax / l.focalMin)
  // most of the change happens in the first part of the zoom
  return l.distortion + (l.distortionTele - l.distortion) * Math.min(1, t * 1.6)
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
