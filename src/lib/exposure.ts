// Real-camera exposure model. Works in EV100 like a light meter.
//
//   EV100 = log2(N^2 / t) - log2(ISO / 100)
//   exposure scale k = K / 2^EV100 / 2^ND
//
// K is the calibration constant mapping the renderer's radiance units onto
// "sensor" values where an 18% grey card lands at 0.18. It was chosen so the
// sunny-16 rule (EV100 ~15) produces a correctly exposed daylight frame.

import type { CameraBody } from './bodies'
import type { LensSpec } from './lenses'
import type { ExposureMode } from '../state/store'

export const K_CAL = 327680

export interface ExposureInput {
  mode: ExposureMode
  meteredLum: number // average scene luminance in renderer units (pre-exposure)
  evComp: number
  tstop: number
  iso: number
  nd: number
  shutterAngle: number
  fps: number
  lens: LensSpec
  body: CameraBody
}

export interface ExposureResult {
  N: number
  t: number // seconds
  iso: number
  nd: number
  shutterAngle: number
  scale: number // multiply radiance by this
  meter: number // EV offset from metered-correct (manual mode readout)
}

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x))
const log2 = Math.log2

export function computeExposure(i: ExposureInput): ExposureResult {
  const lum = Math.max(i.meteredLum, 1e-9)
  // EV100 (no ND) that maps the metered average to middle grey
  // Low-light key: cameras and colourists keep a night scene dark rather than
  // lifting it to mid-grey (Krawczyk et al. 2005 key value). Below ~0.3 cd/m²
  // average the target drops by up to 3 EV, so a city at night reads as night
  // with its lights near the top of the range.
  const lumCd = lum * K_CAL / 1.44
  const nightBias = clamp(Math.log10(0.3 / lumCd) * 0.9, 0, 3)
  const targetScale = (0.18 / lum) * Math.pow(2, i.evComp - nightBias)
  const evReq = log2(K_CAL / targetScale) // EV100 needed, ND 0
  const tMaxFps = 1 / i.fps
  const tFromAngle = (i.shutterAngle / 360) / i.fps
  let N = clamp(i.tstop, i.lens.tStopMin, i.lens.tStopMax)
  let t = tFromAngle
  let iso = i.iso
  const nd = i.nd
  const ev = evReq + nd // ND lets in less light: need a brighter EV setting

  switch (i.mode) {
    case 'manual':
      break
    case 'aperture': {
      // fixed N and ISO, solve t, then let ISO float if t clamps
      t = (N * N) / Math.pow(2, ev + log2(iso / 100))
      if (t > tMaxFps) {
        t = tMaxFps
        iso = clamp(100 * (N * N) / (t * Math.pow(2, ev)), i.body.baseISO * 0.5, i.body.maxISO)
      } else if (t < 1 / 16000) t = 1 / 16000
      break
    }
    case 'shutter': {
      // fixed t, solve N, ISO floats to cover the rest
      N = Math.sqrt(t * Math.pow(2, ev + log2(iso / 100)))
      if (N < i.lens.tStopMin || N > i.lens.tStopMax) {
        N = clamp(N, i.lens.tStopMin, i.lens.tStopMax)
        iso = clamp(100 * (N * N) / (t * Math.pow(2, ev)), i.body.baseISO * 0.5, i.body.maxISO)
      }
      break
    }
    case 'auto':
    default: {
      // Drone-style program: hold the 180° rule and base ISO; use aperture
      // in its sweet spot first, then ISO, then faster shutter as last resort.
      iso = i.body.baseISO
      const sweet = clamp(Math.max(i.lens.tStopMin * 2, 4), i.lens.tStopMin, i.lens.tStopMax)
      N = Math.sqrt(t * Math.pow(2, ev + log2(iso / 100)))
      if (N < i.lens.tStopMin) {
        N = i.lens.tStopMin
        iso = clamp(100 * (N * N) / (t * Math.pow(2, ev)), i.body.baseISO, i.body.maxISO)
      } else if (N > Math.max(sweet, Math.min(i.lens.tStopMax, 8))) {
        N = Math.max(sweet, Math.min(i.lens.tStopMax, 8))
        t = Math.max(1 / 16000, (N * N) / Math.pow(2, ev + log2(iso / 100)))
      }
      break
    }
  }

  const ev100 = log2((N * N) / t) - log2(iso / 100)
  const scale = (K_CAL / Math.pow(2, ev100)) / Math.pow(2, nd)
  return {
    N, t, iso, nd,
    shutterAngle: t * i.fps * 360,
    scale,
    meter: log2(scale / targetScale) + i.evComp,
  }
}

export function formatShutter(t: number): string {
  if (t >= 0.5) return `${t.toFixed(1)}s`
  return `1/${Math.round(1 / t)}`
}

/** Horizontal & vertical field of view (radians) for a lens on a body. */
export function fieldOfView(focalMm: number, body: CameraBody, squeeze: number, aspect: number, focusM: number, breathing: number, coverageMm = 50): { h: number; v: number; sensorUsedW: number; cropped: boolean } {
  // Breathing: focal length grows slightly when focused close.
  const fEff = focalMm * (1 + breathing * 0.12 * Math.min(1, 1 / Math.max(0.3, focusM)))
  // A lens only projects an image circle of `coverageMm`; on a bigger sensor
  // the camera crops to what the lens covers (like a crop/APS-C mode).
  const diag = Math.hypot(body.sensorWidth, body.sensorHeight)
  const crop = Math.min(1, coverageMm / diag)
  // Desqueezed horizontal coverage = sensor width * squeeze. Crop to the
  // output aspect so the frame never shows more than the sensor captures.
  const fullW = body.sensorWidth * crop * squeeze
  const fullH = body.sensorHeight * crop
  let w = fullW, h = fullW / aspect
  if (h > fullH) { h = fullH; w = fullH * aspect }
  return { h: 2 * Math.atan(w / (2 * fEff)), v: 2 * Math.atan(h / (2 * fEff)), sensorUsedW: w / squeeze, cropped: crop < 0.999 }
}
