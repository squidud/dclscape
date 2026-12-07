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
}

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
  { id: 'toy-drone', name: 'Toy Drone · 1/4" 720p-class', platform: 'drone', sensorWidth: 3.6, sensorHeight: 2.7, baseISO: 100, maxISO: 1600, noise: 3.6, dynamicRange: 7.5, defaultLens: 'toy-fixed', defaultShake: 'toy', defaultRig: 'toy-quad', readout: 33,
    codec: { name: 'H.264 · 8 Mbps', compression: 0.85, nr: 0.7, oversharpen: 0.75, chroma420: true, bits: 8, punch: 0.8 } },
  { id: 'budget-drone', name: 'Budget Camera Drone · 1/2.8"', platform: 'drone', sensorWidth: 5.1, sensorHeight: 3.8, baseISO: 100, maxISO: 3200, noise: 2.6, dynamicRange: 9, defaultLens: 'budget-wide', defaultShake: 'budget', defaultRig: 'budget-quad', readout: 28,
    codec: { name: 'H.264 · 25 Mbps', compression: 0.5, nr: 0.45, oversharpen: 0.5, chroma420: true, bits: 8, punch: 0.5 } },
  { id: 'compact-drone', name: 'Compact Drone · 1/1.3"', platform: 'drone', sensorWidth: 9.6, sensorHeight: 7.2, baseISO: 100, maxISO: 6400, noise: 1.6, dynamicRange: 12, defaultLens: 'drone-24', defaultShake: 'drone-compact', defaultRig: 'mini-quad', readout: 22, codec: { name: 'H.264 · 100 Mbps', compression: 0.18, nr: 0.2, oversharpen: 0.25, chroma420: true, bits: 8, punch: 0.15 } },
  { id: 'pro-drone', name: 'Pro Drone · 4/3"', platform: 'drone', sensorWidth: 17.3, sensorHeight: 13, baseISO: 100, maxISO: 12800, noise: 1.0, dynamicRange: 12.8, defaultLens: 'drone-43-24', defaultShake: 'drone-pro', defaultRig: 'gimbal-pro', readout: 16 },
  { id: 'cine-drone', name: 'Cine Drone · Full Frame 8K', platform: 'drone', sensorWidth: 36, sensorHeight: 24, baseISO: 800, maxISO: 25600, noise: 0.55, dynamicRange: 14, defaultLens: 'master-35', defaultShake: 'drone-cine', defaultRig: 'cine-octo', readout: 9 },
  { id: 'fpv-action', name: 'FPV Action Cam · 1/1.9"', platform: 'fpv', sensorWidth: 6.7, sensorHeight: 5.0, baseISO: 100, maxISO: 3200, noise: 2.0, dynamicRange: 10, defaultLens: 'fpv-wide', defaultShake: 'fpv-freestyle', defaultRig: 'fpv-freestyle', readout: 20, codec: { name: 'H.265 · 120 Mbps', compression: 0.15, nr: 0.15, oversharpen: 0.35, chroma420: true, bits: 8, punch: 0.25 } },
  { id: 'cinewhoop', name: 'Cinewhoop · 1/2.3"', platform: 'fpv', sensorWidth: 6.2, sensorHeight: 4.6, baseISO: 100, maxISO: 3200, noise: 2.2, dynamicRange: 9.5, defaultLens: 'fpv-wide', defaultShake: 'fpv-cinewhoop', defaultRig: 'fpv-cinewhoop', readout: 24, codec: { name: 'H.264 · 60 Mbps', compression: 0.3, nr: 0.3, oversharpen: 0.4, chroma420: true, bits: 8, punch: 0.3 } },
  { id: 'heli-s35', name: 'Helicopter Gimbal · S35 6K', platform: 'heli', sensorWidth: 27.03, sensorHeight: 14.26, baseISO: 800, maxISO: 12800, noise: 0.65, dynamicRange: 16, defaultLens: 'heli-zoom', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 10 },
  { id: 'heli-ff', name: 'Helicopter Gimbal · LF 4.5K', platform: 'heli', sensorWidth: 36.7, sensorHeight: 25.54, baseISO: 800, maxISO: 12800, noise: 0.55, dynamicRange: 14.5, defaultLens: 'optimo-24-290', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 12 },
  { id: 'cinema-s35-43', name: 'Cinema S35 · 4:3 sensor', platform: 'cinema', sensorWidth: 24.89, sensorHeight: 18.66, baseISO: 800, maxISO: 12800, noise: 0.6, dynamicRange: 15, defaultLens: 'ana-c40', defaultShake: 'heli-door', defaultRig: 'heli-door', readout: 14 },
  { id: 'film-16-bw', name: '16 mm B&W film', platform: 'cinema', medium: 1, sensorWidth: 10.26, sensorHeight: 7.49, baseISO: 160, maxISO: 800, noise: 1.9, dynamicRange: 9, defaultLens: 'vintage-16-zoom', defaultShake: 'heli-door', defaultRig: 'heli-door', readout: 0 },
  { id: 'tape-composite', name: 'Composite Tape Camcorder · 1/3"', platform: 'cinema', medium: 2, sensorWidth: 4.8, sensorHeight: 3.6, baseISO: 100, maxISO: 1600, noise: 2.3, dynamicRange: 8, defaultLens: 'camcorder-zoom', defaultShake: 'heli-door', defaultRig: 'heli-door', readout: 0 },
  { id: 'eng-interlaced', name: 'Interlaced ENG CCD · 2/3"', platform: 'heli', medium: 3, sensorWidth: 8.8, sensorHeight: 6.6, baseISO: 320, maxISO: 3200, noise: 1.4, dynamicRange: 10, defaultLens: 'eng-servo-zoom', defaultShake: 'heli-gimbal', defaultRig: 'heli-gimbal', readout: 0 },
]

export function getBody(id: string): CameraBody {
  return BODIES.find(b => b.id === id) ?? BODIES[0]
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
