// Mutable per-frame state shared between the render loop and the HUD.
// Deliberately outside React/zustand: it changes 60 times a second.

import { Color, type Box3, type Matrix4, type PerspectiveCamera, type Scene, type Vector3, type WebGLRenderer } from 'three'
import type { TilesRenderer } from '3d-tiles-renderer'
import type { EffectComposer } from 'postprocessing'
import type { ExposureResult } from '../lib/exposure'
import type { ParamValues } from '../lib/timeline'

/** the windows found by the window model, kept for an export (src/glass/glassMarks.ts) */
export interface GlassRecord {
  on: boolean
  record: () => void
  keep: (step: () => void, ms: number, stop: () => void, all?: boolean) => Promise<void>
  play: (frame: number, gl: WebGLRenderer) => Promise<void>
  recorded: () => {
    looks: { at: Vector3; f: Vector3; glass: Uint8Array; geo: Uint8Array; panes: Uint8Array }[]
    mirrors: ({ image: Blob; scale: number } | null)[]; mapToWorld: Matrix4
  } | null
  stop: () => void
}

export interface Runtime {
  values: ParamValues // evaluated at current time
  exposure: ExposureResult | null
  meteredLum: number
  /** scene radiance gain applied after the atmosphere (see render/PreExposure.ts) */
  preExposure: number
  /** direct sun irradiance at the camera (scene units, before clouds), from the atmosphere */
  sunColor: Color
  autoFocus: number // metres
  centerDepth: number
  /** distance (m) to what was rendered at an NDC point last frame, or null when unavailable */
  pickDistance: (ndcX: number, ndcY: number) => number | null
  /** the same without waiting for the graphics card: `got` hears it a few frames later; false when unavailable */
  pickLater: (ndcX: number, ndcY: number, got: (d: number) => void) => boolean
  /** the last frame's depth as a w x h distance map (see DofPass.distanceMap), or null when unavailable */
  readDepth: (w: number, h: number) => import('../render/annotations').DepthMap | null
  /** the newest one that is there without waiting, for the live view */
  readDepthLater: (w: number, h: number) => import('../render/annotations').DepthMap | null
  agl: number // metres above ground at camera
  sunElevation: number
  fovH: number
  focalEff: number
  sensorUsedW: number // active sensor width after image-circle and aspect crop, mm
  gl: WebGLRenderer | null
  scene: Scene | null
  camera: PerspectiveCamera | null
  rig: PerspectiveCamera | null
  composer: EffectComposer | null
  tiles: TilesRenderer | null
  /** null in released versions */
  glass: GlassRecord | null
  advance: ((timestamp: number) => void) | null
  lastAppliedTime: number
  forceApply: boolean
  /** lens image circle smaller than the sensor → camera crops */
  sensorCrop: boolean
  /** camera angular velocity, rad/s (camera-local yaw/pitch) */
  angVel: { yaw: number; pitch: number }
  /** current platform disturbance (deg / m), for rolling shutter & HUD */
  shake: { yaw: number; pitch: number; roll: number; x: number; y: number; z: number }
  exportMode: boolean
  /** a frame-by-frame screen recorder (tools/capture/record.mjs) moves the playhead itself */
  externalClock: boolean
  /** export: shot time to advance auto exposure by on the next step (Infinity = snap) */
  exposureAdaptDt: number
  /** the rig has been moved away from the keyed pose at the playhead */
  poseOffKey: boolean
  /** motion-blur sub-frames per exported frame (each covers 1/n of the shutter) */
  exportSubframes: number
  /** export: this render is only settling tiles / warming temporal effects (its image is discarded) */
  exportWarm: boolean
  /** export: this render only settles tiles (no clouds drawn; the next renders re-converge them) */
  exportSettling: boolean
  /** a placement click just happened: the click that follows must not start flying (performance.now ms) */
  ignoreClickUntil: number
  /** export: volumetric cloud quality preset for this render */
  exportClouds: 'high' | 'ultra'
  /**
   * export in pieces: set while a render only draws the scene into one piece
   * of the frame (pixels, top-left origin, of the full output frame). The
   * camera then has a view offset for that piece and no effects run.
   */
  exportRegion: { x: number; y: number; w: number; h: number } | null
  /** the camera renders this much wider than the frame for the lens model (lensFill), set by CameraRig */
  lensFill: number
  /** export in pieces is on for this frame: autofocus moves only when the exporter says so */
  regionExport: boolean
  /** export in pieces: shot time to advance focus by on the next step (Infinity = snap) */
  focusAdaptDt: number
  /** loaded splat: local bounds (centres) and load state */
  splat: { box: Box3 | null; count: number; state: 'none' | 'loading' | 'ready' | 'error'; error: string }
  splatSamples: Vector3[]
  splatColors: [number, number, number][]
  exportTime: number
  /** an export is waiting for the road heights to settle: the lights' ground map takes new heights at once instead of easing */
  groundSnap: boolean
  tilesBusy: () => boolean
  frameCounter: number
  attribution: string
  /** OpenStreetMap credit while ground traffic uses OSM data */
  osmCredit: string
  /** ground traffic is on and has a network */
  groundTraffic: boolean
  listeners: Set<() => void>
}

export const runtime: Runtime = {
  values: {},
  exposure: null,
  meteredLum: 0.01,
  preExposure: 1,
  sunColor: new Color(0, 0, 0),
  autoFocus: 1000,
  centerDepth: 1000,
  pickDistance: () => null,
  readDepth: () => null,
  readDepthLater: () => null,
  pickLater: () => false,
  agl: 0,
  sunElevation: 0,
  fovH: 1,
  focalEff: 24,
  sensorUsedW: 36,
  gl: null,
  scene: null,
  camera: null,
  rig: null,
  composer: null,
  tiles: null,
  glass: null,
  advance: null,
  lastAppliedTime: -1,
  forceApply: true,
  sensorCrop: false,
  angVel: { yaw: 0, pitch: 0 },
  shake: { yaw: 0, pitch: 0, roll: 0, x: 0, y: 0, z: 0 },
  exportMode: false,
  externalClock: false,
  exposureAdaptDt: 0,
  poseOffKey: false,
  exportSubframes: 1,
  exportWarm: false,
  exportSettling: false,
  ignoreClickUntil: 0,
  exportClouds: 'high',
  exportRegion: null,
  lensFill: 1,
  regionExport: false,
  focusAdaptDt: 0,
  splat: { box: null, count: 0, state: 'none', error: '' },
  splatSamples: [],
  splatColors: [],
  exportTime: 0,
  groundSnap: false,
  tilesBusy: () => false,
  frameCounter: 0,
  attribution: '',
  osmCredit: '',
  groundTraffic: false,
  listeners: new Set(),
}

export function notifyRuntime(): void {
  runtime.listeners.forEach(l => l())
}
