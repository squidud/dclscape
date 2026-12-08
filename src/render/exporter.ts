// Offline renderer. Takes over the R3F loop, renders every output frame at
// full resolution with:
//  - tiles streamed to completion (or a timeout) at export-grade detail,
//  - temporal warm-up for the volumetric clouds,
//  - N sub-frames spread over the shutter interval, each with sub-pixel
//    jitter, accumulated in linear light => true shutter-angle motion blur
//    and supersampled anti-aliasing,
//  - a single encode to Rec.709 display or camera log.

import { BufferTarget, CanvasSource, Mp4OutputFormat, Output, QUALITY_VERY_HIGH, canEncodeVideo } from 'mediabunny'
import { groundStatus } from './GroundTraffic'
import { HalfFloatType, type WebGLRenderTarget } from 'three'
import { EXRExporter, ZIP_COMPRESSION } from 'three/addons/exporters/EXRExporter.js'

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { passRefs } from './Effects'
import { CameraPass } from './CameraPass'
import { encodePNG16, toImageData } from './encoders'
import { getBody, RESOLUTIONS } from '../lib/bodies'
import { LOG_FORMATS } from '../lib/color'
import { nativePickDirectory, nativeSave } from '../lib/native'

export type ExportFormat = 'mp4' | 'mp4-log' | 'png8' | 'png16-log' | 'exr' | 'jpg'

export interface ExportOptions {
  format: ExportFormat
  start: number
  end: number
  customRange?: boolean // a deliberately trimmed video range
  motionSamples: number // sub-frames per frame
  waitForTiles: boolean
  tileQuality: number // errorTarget (lower = more detail)
  warmup: number // frames rendered before capture for temporal effects
  /** volumetric clouds: 'high' as in the preview (default), 'ultra' finer steps near the camera and sharper cloud shadows */
  cloudQuality?: 'high' | 'ultra'
  /** render one frame at `start` to a single image file */
  still?: boolean
  directory?: FileSystemDirectoryHandle
  outputName?: string
}

export interface R3FHandles {
  setFrameloop: (f: 'always' | 'demand' | 'never') => void
  setSize: (w: number, h: number) => void
  setDpr: (d: number) => void
  getSize: () => { width: number; height: number }
  getDpr: () => number
}
export const r3f: { current: R3FHandles | null } = { current: null }

const halton = (i: number, b: number): number => {
  let f = 1, r = 0
  while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b) }
  return r
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

export async function canEncodeH264(w: number, h: number): Promise<boolean> {
  try { return await canEncodeVideo('avc', { width: w, height: h }) } catch { return false }
}

interface Sink {
  write: (frame: number, px: Float32Array, w: number, h: number) => Promise<void>
  close: () => Promise<void>
}

async function makeSink(opts: ExportOptions, w: number, h: number, fps: number, name: string, credit: string): Promise<Sink> {
  const st = getState()
  const fmt = LOG_FORMATS.find(f => f.id === st.project.logFormat) ?? LOG_FORMATS[0]
  const burn = st.project.burnAttribution && credit !== ''
  const pad = (n: number): string => n.toString().padStart(5, '0')

  if (opts.still === true) return makeStillSink(opts, w, h, fps, name, credit, burn, fmt)

  if (opts.format === 'mp4' || opts.format === 'mp4-log') {
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d')!
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() })
    const source = new CanvasSource(canvas, { codec: 'avc', quality: QUALITY_VERY_HIGH, keyFrameInterval: 1 })
    output.addVideoTrack(source, { frameRate: fps })
    await output.start()
    return {
      write: async (frame, px) => {
        ctx.putImageData(toImageData(px, w, h), 0, 0)
        if (burn) drawCredit(ctx, credit, w, h)
        await source.add(frame / fps, 1 / fps)
      },
      close: async () => {
        await output.finalize()
        const buf = (output.target as BufferTarget).buffer!
        const suffix = opts.format === 'mp4-log' ? `_${fmt.id}` : ''
        await saveFile(new Blob([buf], { type: 'video/mp4' }), `${name}${suffix}.mp4`, opts.directory)
      },
    }
  }

  // image sequences go into a folder the user picks
  const dir = opts.directory ?? await pickDirectory()
  const sub = await dir.getDirectoryHandle(`${name}_${opts.format}`, { create: true })
  const writeFile = async (fname: string, blob: Blob): Promise<void> => {
    const fh = await sub.getFileHandle(fname, { create: true })
    const ws = await fh.createWritable()
    await ws.write(blob)
    await ws.close()
  }
  const meta = [
    `DCLScape render: ${name}`,
    `Frames: ${Math.round((opts.end - opts.start) * fps)} @ ${fps} fps, ${w}x${h}`,
    opts.format === 'png16-log' ? `Encoding: ${fmt.name} (16-bit PNG). ${fmt.note}` : opts.format === 'exr' ? 'Encoding: scene-linear, Rec.709 primaries, D65, half-float EXR. 0.18 = middle grey.' : 'Encoding: Rec.709/sRGB display, 8-bit PNG.',
    credit !== '' ? `Map data: ${credit}` : '',
  ].filter(Boolean).join('\n')
  await writeFile('README.txt', new Blob([meta], { type: 'text/plain' }))

  if (opts.format === 'exr') {
    const exporter = new EXRExporter()
    const tgt = CameraPass.createFloatTarget(w, h)
    return {
      write: async (frame, px) => {
        // EXRExporter reads from a render target; upload via a texture copy
        // is avoided by re-reading the encode target directly (see below).
        void px
        const data = await exporter.parse(runtime.gl!, exportTargets.out!, { type: HalfFloatType, compression: ZIP_COMPRESSION })
        await writeFile(`${name}.${pad(frame)}.exr`, new Blob([data as BlobPart], { type: 'image/x-exr' }))
      },
      close: async () => { tgt.dispose() },
    }
  }
  if (opts.format === 'png16-log') {
    return {
      write: async (frame, px) => {
        await writeFile(`${name}.${pad(frame)}.png`, await encodePNG16(px, w, h, { Software: 'DCLScape', Description: fmt.name, ...(credit !== '' ? { Copyright: credit } : {}) }))
      },
      close: async () => {},
    }
  }
  // png8
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d')!
  return {
    write: async (frame, px) => {
      ctx.putImageData(toImageData(px, w, h), 0, 0)
      if (burn) drawCredit(ctx, credit, w, h)
      await writeFile(`${name}.${pad(frame)}.png`, await canvas.convertToBlob({ type: 'image/png' }))
    },
    close: async () => {},
  }
}

function drawCredit(ctx: OffscreenCanvasRenderingContext2D, credit: string, w: number, h: number): void {
  const size = Math.max(10, Math.round(h * 0.011))
  ctx.font = `${size}px Helvetica, Arial, sans-serif`
  ctx.textAlign = 'right'
  ctx.textBaseline = 'bottom'
  ctx.fillStyle = 'rgba(255,255,255,0.55)'
  ctx.shadowColor = 'rgba(0,0,0,0.5)'
  ctx.shadowBlur = 2
  ctx.fillText(credit, w - size, h - size * 0.6)
  ctx.shadowBlur = 0
}

export async function pickDirectory(): Promise<FileSystemDirectoryHandle> {
  const native = await nativePickDirectory()
  if (native != null) return native
  const w = window as unknown as { showDirectoryPicker?: (o?: object) => Promise<FileSystemDirectoryHandle> }
  if (w.showDirectoryPicker == null) throw new Error('Image sequences need a Chromium-based browser (folder access).')
  return await w.showDirectoryPicker({ mode: 'readwrite', id: 'dclscape-export' })
}

const FILE_KINDS: Record<string, { desc: string; mime: string }> = {
  mp4: { desc: 'MP4 video', mime: 'video/mp4' },
  png: { desc: 'PNG image', mime: 'image/png' },
  jpg: { desc: 'JPEG image', mime: 'image/jpeg' },
  exr: { desc: 'OpenEXR image', mime: 'image/x-exr' },
}

/** Single-frame sink: encode the frame and offer one save dialog. */
function makeStillSink(opts: ExportOptions, w: number, h: number, fps: number, name: string, credit: string, burn: boolean, fmt: { id: string; name: string }): Sink {
  let blob: Blob | null = null
  let fname = ''
  const tc = (t: number): string => { const f = Math.round(t * fps); return `f${f.toString().padStart(5, '0')}` }
  return {
    write: async (_frame, px) => {
      if (opts.format === 'exr') {
        const data = await new EXRExporter().parse(runtime.gl!, exportTargets.out!, { type: HalfFloatType, compression: ZIP_COMPRESSION })
        blob = new Blob([data as BlobPart], { type: 'image/x-exr' })
        fname = `${name}_${tc(opts.start)}.exr`
      } else if (opts.format === 'png16-log') {
        blob = await encodePNG16(px, w, h, { Software: 'DCLScape', Description: fmt.name, ...(credit !== '' ? { Copyright: credit } : {}) })
        fname = `${name}_${tc(opts.start)}_${fmt.id}.png`
      } else {
        const canvas = new OffscreenCanvas(w, h)
        const ctx = canvas.getContext('2d')!
        ctx.putImageData(toImageData(px, w, h), 0, 0)
        if (burn) drawCredit(ctx, credit, w, h)
        const jpg = opts.format === 'jpg'
        blob = await canvas.convertToBlob(jpg ? { type: 'image/jpeg', quality: 0.95 } : { type: 'image/png' })
        fname = `${name}_${tc(opts.start)}.${jpg ? 'jpg' : 'png'}`
      }
    },
    close: async () => { if (blob != null) await saveFile(blob, fname, opts.directory) },
  }
}

async function saveFile(blob: Blob, name: string, directory?: FileSystemDirectoryHandle): Promise<void> {
  if (directory != null) {
    const file = await directory.getFileHandle(name, { create: true })
    const writer = await file.createWritable()
    await writer.write(blob)
    await writer.close()
    return
  }
  const ext = name.split('.').pop()!.toLowerCase()
  const kind = FILE_KINDS[ext] ?? FILE_KINDS.mp4
  if (await nativeSave(blob, name, { name: kind.desc, extensions: [ext] })) return
  const w = window as unknown as { showSaveFilePicker?: (o?: object) => Promise<FileSystemFileHandle> }
  if (w.showSaveFilePicker != null) {
    try {
      const fh = await w.showSaveFilePicker({ suggestedName: name, types: [{ description: kind.desc, accept: { [kind.mime]: [`.${ext}`] } }] })
      const ws = await fh.createWritable()
      await ws.write(blob)
      await ws.close()
      return
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e
    }
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10000)
}

const exportTargets: { accum: WebGLRenderTarget | null; out: WebGLRenderTarget | null } = { accum: null, out: null }

export interface ExportProgress { frame: number; total: number; stage: string; eta: number; preview?: string }

export async function runExport(opts: ExportOptions, onProgress: (p: ExportProgress) => void, signal: AbortSignal): Promise<void> {
  const st = getState()
  const { project } = st
  const medium = getBody(project.bodyId).medium
  const gl = runtime.gl, composer = runtime.composer, handles = r3f.current, passes = passRefs.current
  if (gl == null || composer == null || handles == null || passes == null || runtime.advance == null) throw new Error('Renderer not ready')
  const res = RESOLUTIONS.find(r => r.id === project.resolutionId) ?? RESOLUTIONS[0]
  const { w, h } = res
  const fps = project.fps
  const total = opts.still === true ? 1 : Math.max(1, Math.round((opts.end - opts.start) * fps))
  const name = opts.outputName ?? (project.name.replace(/[^\w-]+/g, '_') || 'dclscape')
  const credits = [runtime.attribution, runtime.osmCredit].filter(s => s !== '').join(' · ')
  const credit = credits !== '' ? `Map data: ${credits}` : ''
  const isLog = opts.format === 'mp4-log' || opts.format === 'png16-log' || opts.format === 'exr'

  const sink = await makeSink(opts, w, h, fps, name, credit)

  // take over rendering
  const prevSize = handles.getSize()
  const prevDpr = handles.getDpr()
  const prevError = runtime.tiles?.errorTarget ?? 8
  handles.setFrameloop('never')
  handles.setDpr(1)
  handles.setSize(w, h)
  runtime.exportClouds = opts.cloudQuality ?? 'high' // read by Effects when `exporting` flips
  st.setUI({ exporting: true, playing: false })
  runtime.exportMode = true
  if (runtime.tiles != null) runtime.tiles.errorTarget = opts.tileQuality
  // Tile parsing is latency-bound (decode runs off-thread): 5 at a time
  // managed ~12 tiles/s, 64 ~60/s. And only load what the frame shows: no
  // ancestor fallbacks or off-screen siblings (they only smooth camera moves).
  const tq = runtime.tiles as unknown as { parseQueue: { maxJobs: number }; loadAncestors: boolean; loadSiblings: boolean } | null
  const prevTiles = tq == null ? null : { jobs: tq.parseQueue.maxJobs, anc: tq.loadAncestors, sib: tq.loadSiblings }
  if (tq != null) { tq.parseQueue.maxJobs = 64; tq.loadAncestors = false; tq.loadSiblings = false }
  const accum = CameraPass.createFloatTarget(w, h)
  const out = CameraPass.createFloatTarget(w, h)
  exportTargets.accum = accum
  exportTargets.out = out
  const px = new Float32Array(w * h * 4)
  const cam = passes.camera
  const savedMode = cam.params.mode
  let clock = performance.now()
  const step = (dtMs: number): void => { clock += dtMs; runtime.advance!(clock) }
  const t0 = performance.now()

  try {
    await sleep(50)
    // cars the previous frame could not place (no surface under them): the
    // next frame doesn't wait for those again
    let stuck = 0
    for (let f = 0; f < total; f++) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
      const t = opts.start + f / fps
      // 1. stream tiles for this viewpoint
      cam.accumTarget = null
      cam.outputTarget = out // keep preview off-screen
      runtime.exportTime = t
      ;(runtime as unknown as { jitter?: [number, number] }).jitter = [0, 0]
      runtime.exportWarm = true
      if (opts.waitForTiles) {
        // these renders only stream tiles and are thrown away: skip the cloud
        // raymarch (most of a render's cost). Warm-up below re-converges them.
        runtime.exportSettling = true
        const settleStart = performance.now()
        // the first frame loads the whole view from cold (a minute or more at
        // 4K); later frames only add what the move reveals
        const deadline = settleStart + (f === 0 ? 120000 : 25000)
        let calm = 0
        let lastRender = -Infinity
        // some cars can never be placed (no tile surface under that stretch
        // of road: over water, off the loaded area): wait while placement is
        // still making progress, not until every last one is placed. That
        // wait used to run the full 25 s on every frame.
        let lastUnplaced = Infinity, progressAt = performance.now()
        while (calm < 3 && performance.now() < deadline) {
          // a full-size render costs ~0.4 s of main thread at 4K, and tile
          // parsing needs that same thread: rendering every pass starved it to
          // a few tiles a second. Render (to refresh traffic and the tile set)
          // about once a second and otherwise just let the tiles stream.
          // (traffic heights are measured during renders: render every pass
          // once the tiles are in)
          if (performance.now() - lastRender > 1000 || calm > 0 || !runtime.tilesBusy()) {
            step(1000 / fps)
            lastRender = performance.now()
          } else {
            runtime.tiles?.update()
          }
          await sleep(50)
          // traffic: cars in view are hidden until their road height is measured
          // from the tiles; wait for that too so they don't pop in mid-shot
          // and for heights still moving as finer tiles arrive (capped: a moving
          // camera keeps refining tiles, and that must not stall every frame)
          const un = groundStatus.unplaced ?? 0
          if (un < lastUnplaced || runtime.tilesBusy()) { if (un < lastUnplaced) lastUnplaced = un; progressAt = performance.now() }
          const placing = (un > stuck && performance.now() - progressAt < 1500) || (groundStatus.refining === true && performance.now() - settleStart < 4000)
          calm = runtime.tilesBusy() || placing ? 0 : calm + 1
          if (signal.aborted) break
          onProgress({ frame: f, total, stage: runtime.tilesBusy() ? 'Streaming tiles' : placing ? 'Placing traffic' : 'Settling', eta: 0 })
        }
        stuck = groundStatus.unplaced ?? 0
      }
      runtime.exportSettling = false
      // 2. warm temporal effects at this time
      for (let i = 0; i < opts.warmup; i++) step(1000 / fps)
      // auto exposure: frame 0 starts settled (as the paused preview is),
      // then it adapts once per frame in shot time
      runtime.exposureAdaptDt = f === 0 ? Infinity : 1 / fps
      step(1000 / fps)
      step(1000 / fps) // let the meter's async read land
      runtime.exportWarm = false

      // 3. accumulate sub-frames across the shutter interval
      gl.setRenderTarget(accum)
      gl.setClearColor(0x000000, 0)
      gl.clear(true, false, false)
      const S = Math.max(1, opts.motionSamples)
      // the real exposure time of this frame (auto/shutter-priority exposure
      // may pick a faster shutter than the nominal angle), so motion blur in
      // the render matches the exposure the HUD shows and the preview uses
      const weave = !opts.still && !isLog && (medium === 2 || medium === 3)
      const fields = weave ? 2 : 1
      const shutter = Math.min(runtime.exposure?.t ?? (project.shutterAngle / 360) / fps, 1 / (fps * fields))
      cam.accumTarget = accum
      cam.accumWeight = 1 / S
      runtime.exportSubframes = S
      for (let field = 0; field < fields; field++) {
        cam.params.fieldParity = weave ? field : -1 // field 0 (top lines) is exposed first
        const fieldTime = weave ? (field - 0.5) / (2 * fps) : 0
        for (let s = 0; s < S; s++) {
          runtime.exportTime = t + fieldTime + (S > 1 ? (s / (S - 1) - 0.5) * shutter : 0)
          ;(runtime as unknown as { jitter?: [number, number] }).jitter = S > 1 ? [halton(s + 1, 2) - 0.5, halton(s + 1, 3) - 0.5] : [0, 0]
          step(1000 / fps / (S * fields))
        }
      }
      cam.params.fieldParity = -1
      cam.accumTarget = null

      // 4. encode once
      cam.params.mode = isLog ? 1 : 0
      if (opts.format === 'exr') {
        cam.params.curve = 0
        cam.params.gamut.identity()
      }
      cam.encode(gl, accum, out, !isLog)
      cam.params.mode = savedMode
      gl.readRenderTargetPixels(out, 0, 0, w, h, px)
      await sink.write(f, px, w, h)

      const elapsed = (performance.now() - t0) / 1000
      const eta = (elapsed / (f + 1)) * (total - f - 1)
      onProgress({ frame: f + 1, total, stage: 'Rendering', eta, preview: f % 6 === 0 ? previewURL(px, w, h) : undefined })
    }
    onProgress({ frame: total, total, stage: 'Finalising', eta: 0 })
    await sink.close()
  } finally {
    cam.accumTarget = null
    cam.params.fieldParity = -1
    cam.outputTarget = null
    cam.params.mode = savedMode
    runtime.exportMode = false
    runtime.exportSettling = false
    runtime.exportSubframes = 1
    runtime.exportWarm = false
    ;(runtime as unknown as { jitter?: [number, number] }).jitter = undefined
    if (runtime.tiles != null) runtime.tiles.errorTarget = prevError
    if (tq != null && prevTiles != null) { tq.parseQueue.maxJobs = prevTiles.jobs; tq.loadAncestors = prevTiles.anc; tq.loadSiblings = prevTiles.sib }
    accum.dispose()
    out.dispose()
    exportTargets.accum = null
    exportTargets.out = null
    handles.setSize(prevSize.width, prevSize.height)
    handles.setDpr(prevDpr)
    handles.setFrameloop('always')
    getState().setUI({ exporting: false })
    runtime.forceApply = true
  }
}

let previewCanvas: OffscreenCanvas | null = null
let previewObjectUrl: string | null = null
function previewURL(px: Float32Array, w: number, h: number): string {
  // small thumbnail of the latest frame for the progress dialog
  const s = 320 / w
  const pw = 320, ph = Math.round(h * s)
  previewCanvas ??= new OffscreenCanvas(pw, ph)
  if (previewCanvas.height !== ph) { previewCanvas.width = pw; previewCanvas.height = ph }
  const ctx = previewCanvas.getContext('2d')!
  const img = ctx.createImageData(pw, ph)
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const sx = Math.floor(x / s), sy = h - 1 - Math.floor(y / s)
    const i = (sy * w + sx) * 4, o = (y * pw + x) * 4
    img.data[o] = Math.min(255, px[i] * 255); img.data[o + 1] = Math.min(255, px[i + 1] * 255); img.data[o + 2] = Math.min(255, px[i + 2] * 255); img.data[o + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  // synchronous data URL via a regular canvas
  const c = document.createElement('canvas')
  c.width = pw; c.height = ph
  c.getContext('2d')!.drawImage(previewCanvas, 0, 0)
  if (previewObjectUrl != null) previewObjectUrl = null
  return c.toDataURL('image/jpeg', 0.7)
}
