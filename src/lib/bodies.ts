import type { LookId } from './looks'

// Camera bodies / platforms. A body sets the sensor (which drives field of
// view, depth of field and noise) and which lenses are typical for it.

export interface CameraBody {
  id: string
  name: string
  platform: 'drone' | 'fpv' | 'heli' | 'cinema'
  sensorWidth: number // mm
  sensorHeight: number // mm
  baseISO: number
  maxISO: number
  noise: number // relative read noise; small sensors are noisier
  dynamicRange: number // stops, drives highlight roll-off before clipping
  defaultLens: string
  defaultShake: string
  /** default flight rig (src/sim/rigs.ts) */
  defaultRig?: string
  /** rolling-shutter readout time, ms (0 = global shutter) */
  readout?: number
  /** in-camera processing + delivery codec of cheap cameras */
  codec?: CodecSpec
  medium?: 1 | 2 | 3
  maker?: string
  /** the camera's own colour (looks.ts); without one the Camera view uses AgX */
  look?: LookId
  /** what the look rests on, when that isn't this very camera */
  lookBasis?: string
  drBy?: FigureSource
  readoutBy?: FigureSource
  /** made-up camera of an earlier version: kept so old projects look the same, not offered */
  legacy?: boolean
}

/** who a figure comes from: the maker, a lab test (CineD), or our own estimate */
export type FigureSource = 'maker' | 'lab' | 'estimate'

export interface CodecSpec {
  name: string
  /** 0 pristine .. 1 starved bitrate: macroblocking, mosquito noise, banding */
  compression: number
  /** smeary temporal/spatial noise reduction 0..1 */
  nr: number
  /** in-camera oversharpening with halos 0..1 */
  oversharpen: number
  /** 4:2:0 chroma subsampling */
  chroma420: boolean
  /** 8-bit gradients (banding) */
  bits: 8 | 10
  /** consumer auto-tone: crushed blacks, punchy saturation, clipped highlights */
  punch: number
}

export const BODIES: CameraBody[] = [
  // --- real cameras ---------------------------------------------------------
  // Names are used only to say which camera is simulated; DCLScape is not affiliated
  // with their makers. Sensor size, ISO and readout are published figures (makers'
  // spec sheets, CineD lab tests); `measured` says what stands behind the picture.
  { id: 'dji-mavic3-pro', name: 'DJI Mavic 3 Pro', maker: 'DJI', platform: 'drone', sensorWidth: 17.3, sensorHeight: 13, baseISO: 100, maxISO: 6400, noise: 1.0, dynamicRange: 12.8, drBy: 'maker', defaultLens: 'dji-mavic3-24', defaultShake: 'drone-pro', defaultRig: 'gimbal-pro', readout: 16, readoutBy: 'estimate', look: 'mavic3' },
  { id: 'dji-inspire3', name: 'DJI Inspire 3 · X9-8K', maker: 'DJI', platform: 'drone', sensorWidth: 36, sensorHeight: 24, baseISO: 800, maxISO: 6400, noise: 0.55, dynamicRange: 13.4, drBy: 'lab', defaultLens: 'dji-dl-35', defaultShake: 'drone-cine', defaultRig: 'cine-octo', readout: 16.3, readoutBy: 'lab', look: 'dji', lookBasis: 'Estimate: taken from 7 other DJI cameras, not from an Inspire 3.' },
  { id: 'dji-mini2', name: 'DJI Mini 2', maker: 'DJI', platform: 'drone', sensorWidth: 6.17, sensorHeight: 4.55, baseISO: 100, maxISO: 3200, noise: 2.0, dynamicRange: 10.5, drBy: 'estimate', defaultLens: 'dji-mini2-24', defaultShake: 'drone-pro', defaultRig: 'gimbal-pro', readout: 24, readoutBy: 'estimate', look: 'mini2', codec: { name: 'H.264 · 100 Mbps', compression: 0.2, nr: 0.3, oversharpen: 0.35, chroma420: true, bits: 8, punch: 0.2 } },
  { id: 'gopro-hero11', name: 'GoPro HERO11 Black', maker: 'GoPro', platform: 'fpv', sensorWidth: 6.7, sensorHeight: 5.0, baseISO: 100, maxISO: 6400, noise: 2.0, dynamicRange: 11, drBy: 'estimate', defaultLens: 'gopro-hero11-wide', defaultShake: 'fpv-freestyle', defaultRig: 'fpv-freestyle', readout: 20, readoutBy: 'estimate', look: 'action', lookBasis: 'Estimate: borrowed from the Osmo Action. GoPro raw photos hold no finished picture to measure.', codec: { name: 'H.265 · 120 Mbps', compression: 0.15, nr: 0.15, oversharpen: 0.35, chroma420: true, bits: 10, punch: 0.25 } },
  { id: 'dji-osmo-action', name: 'DJI Osmo Action', maker: 'DJI', platform: 'fpv', sensorWidth: 6.17, sensorHeight: 4.55, baseISO: 100, maxISO: 3200, noise: 2.2, dynamicRange: 10, drBy: 'estimate', defaultLens: 'dji-osmo-action-wide', defaultShake: 'fpv-cinewhoop', defaultRig: 'fpv-cinewhoop', readout: 24, readoutBy: 'estimate', look: 'action', codec: { name: 'H.264 · 100 Mbps', compression: 0.2, nr: 0.3, oversharpen: 0.4, chroma420: true, bits: 8, punch: 0.3 } },
  { id: 'sony-fx3', name: 'Sony FX3', maker: 'Sony', platform: 'cinema', sensorWidth: 35.6, sensorHeight: 23.8, baseISO: 640, maxISO: 102400, noise: 0.5, dynamicRange: 13.4, drBy: 'estimate', defaultLens: 'sony-fe-24-70-gm2', defaultShake: 'drone-cine', defaultRig: 'cine-octo', readout: 9, readoutBy: 'estimate', look: 'fx' },
  { id: 'canon-r5', name: 'Canon EOS R5', maker: 'Canon', platform: 'cinema', sensorWidth: 36, sensorHeight: 24, baseISO: 100, maxISO: 51200, noise: 0.65, dynamicRange: 12.5, drBy: 'estimate', defaultLens: 'canon-rf-24-105', defaultShake: 'drone-cine', defaultRig: 'cine-octo', readout: 16, readoutBy: 'estimate', look: 'canon' },
  { id: 'red-komodo', name: 'RED KOMODO 6K', maker: 'RED', platform: 'heli', sensorWidth: 27.03, sensorHeight: 14.26, baseISO: 800, maxISO: 12800, noise: 0.65, dynamicRange: 16, drBy: 'maker', defaultLens: 'fujinon-25-300', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 0, readoutBy: 'maker' },
  { id: 'arri-mini-lf', name: 'ARRI ALEXA Mini LF', maker: 'ARRI', platform: 'heli', sensorWidth: 36.7, sensorHeight: 25.54, baseISO: 800, maxISO: 3200, noise: 0.55, dynamicRange: 14.7, drBy: 'lab', defaultLens: 'angenieux-24-290', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 7.4, readoutBy: 'lab' },
  { id: 'arri-alexa35', name: 'ARRI ALEXA 35', maker: 'ARRI', platform: 'cinema', sensorWidth: 27.99, sensorHeight: 19.22, baseISO: 800, maxISO: 6400, noise: 0.5, dynamicRange: 16.3, drBy: 'lab', defaultLens: 'panavision-c40', defaultShake: 'heli-door', defaultRig: 'heli-door', readout: 7.9, readoutBy: 'lab' },
  // --- period cameras (typical of their kind, not one model) ------------------
  { id: 'film-16-bw', name: '16 mm B&W film', platform: 'cinema', medium: 1, sensorWidth: 10.26, sensorHeight: 7.49, baseISO: 160, maxISO: 800, noise: 1.9, dynamicRange: 9, defaultLens: 'angenieux-12-120', defaultShake: 'heli-door', defaultRig: 'heli-door', readout: 0 },
  { id: 'tape-composite', name: 'Composite Tape Camcorder · 1/3"', platform: 'cinema', medium: 2, sensorWidth: 4.8, sensorHeight: 3.6, baseISO: 100, maxISO: 1600, noise: 2.3, dynamicRange: 8, defaultLens: 'camcorder-zoom', defaultShake: 'heli-door', defaultRig: 'heli-door', readout: 0 },
  { id: 'eng-interlaced', name: 'HD ENG 3-CCD · 2/3" 1080i', platform: 'heli', medium: 3, sensorWidth: 9.6, sensorHeight: 5.4, baseISO: 320, maxISO: 3200, noise: 1.4, dynamicRange: 10, defaultLens: 'canon-j14', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 0 },
  // --- earlier made-up cameras --------------------------------------------------
  { legacy: true, id: 'pro-drone', name: 'Pro Drone · 4/3"', platform: 'drone', sensorWidth: 17.3, sensorHeight: 13, baseISO: 100, maxISO: 12800, noise: 1.0, dynamicRange: 12.8, defaultLens: 'drone-43-24', defaultShake: 'drone-pro', defaultRig: 'gimbal-pro', readout: 16 },
  { legacy: true, id: 'cine-drone', name: 'Cine Drone · Full Frame 8K', platform: 'drone', sensorWidth: 36, sensorHeight: 24, baseISO: 800, maxISO: 25600, noise: 0.55, dynamicRange: 14, defaultLens: 'master-35', defaultShake: 'drone-cine', defaultRig: 'cine-octo', readout: 9 },
  { legacy: true, id: 'fpv-action', name: 'FPV Action Cam · 1/1.9"', platform: 'fpv', sensorWidth: 6.7, sensorHeight: 5.0, baseISO: 100, maxISO: 3200, noise: 2.0, dynamicRange: 10, defaultLens: 'fpv-wide', defaultShake: 'fpv-freestyle', defaultRig: 'fpv-freestyle', readout: 20, codec: { name: 'H.265 · 120 Mbps', compression: 0.15, nr: 0.15, oversharpen: 0.35, chroma420: true, bits: 8, punch: 0.25 } },
  { legacy: true, id: 'cinewhoop', name: 'Cinewhoop · 1/2.3"', platform: 'fpv', sensorWidth: 6.2, sensorHeight: 4.6, baseISO: 100, maxISO: 3200, noise: 2.2, dynamicRange: 9.5, defaultLens: 'fpv-wide', defaultShake: 'fpv-cinewhoop', defaultRig: 'fpv-cinewhoop', readout: 24, codec: { name: 'H.264 · 60 Mbps', compression: 0.3, nr: 0.3, oversharpen: 0.4, chroma420: true, bits: 8, punch: 0.3 } },
  { legacy: true, id: 'heli-s35', name: 'Helicopter Gimbal · S35 6K', platform: 'heli', sensorWidth: 27.03, sensorHeight: 14.26, baseISO: 800, maxISO: 12800, noise: 0.65, dynamicRange: 16, defaultLens: 'heli-zoom', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 10 },
  { legacy: true, id: 'heli-ff', name: 'Helicopter Gimbal · LF 4.5K', platform: 'heli', sensorWidth: 36.7, sensorHeight: 25.54, baseISO: 800, maxISO: 12800, noise: 0.55, dynamicRange: 14.5, defaultLens: 'optimo-24-290', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 12 },
  { legacy: true, id: 'cinema-s35-43', name: 'Cinema S35 · 4:3 sensor', platform: 'cinema', sensorWidth: 24.89, sensorHeight: 18.66, baseISO: 800, maxISO: 12800, noise: 0.6, dynamicRange: 15, defaultLens: 'ana-c40', defaultShake: 'heli-door', defaultRig: 'heli-door', readout: 14 },
]

export function getBody(id: string): CameraBody {
  // removed bodies (toy, budget and compact drones) open as the Pro Drone
  return BODIES.find(b => b.id === id) ?? BODIES.find(b => b.id === 'pro-drone') ?? BODIES[0]
}

export interface Resolution { id: string; name: string; w: number; h: number }
export const RESOLUTIONS: Resolution[] = [
  { id: 'hd', name: 'HD 1920×1080', w: 1920, h: 1080 },
  { id: 'uhd', name: 'UHD 3840×2160', w: 3840, h: 2160 },
  { id: 'dci4k', name: 'DCI 4K 4096×2160', w: 4096, h: 2160 },
  { id: 'scope2k', name: 'Scope 2.39 2048×858', w: 2048, h: 858 },
  { id: 'scope4k', name: 'Scope 2.39 4096×1716', w: 4096, h: 1716 },
  { id: 'vertical', name: 'Vertical 1080×1920', w: 1080, h: 1920 },
  { id: 'square', name: 'Square 2160×2160', w: 2160, h: 2160 },
  { id: 'sd43', name: 'SD 4:3 · 640×480', w: 640, h: 480 },
]

export const FRAME_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60]
export const ISO_STEPS = [50, 64, 80, 100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1280, 1600, 2000, 2500, 3200, 4000, 5000, 6400, 12800, 25600]
export const SHUTTER_ANGLES = [11.25, 22.5, 45, 90, 144, 172.8, 180, 270, 360]
export const ND_STOPS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
