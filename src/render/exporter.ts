// Offline renderer. Takes over the R3F loop, renders every output frame at
// full resolution with:
//  - tiles streamed to completion (or a timeout) at export-grade detail,
//  - temporal warm-up for the volumetric clouds,
//  - N sub-frames spread over the shutter interval, each with sub-pixel
//    jitter, accumulated in linear light => true shutter-angle motion blur
//    and supersampled anti-aliasing,
//  - a single encode to Rec.709 display or camera log.

import { getSettings } from '../state/settings'
import { CanvasSource, Quality, canEncodeVideo } from 'mediabunny'
import { chooseFile, openMp4, writeDest } from './videoOut'
import { groundStatus } from './GroundTraffic'
import { cityNet } from './CityLights'
import { Scheduler } from '3d-tiles-renderer/core'
import { DataTexture, DataUtils, FloatType, HalfFloatType, RGBAFormat, PerspectiveCamera, type Camera, type WebGLRenderTarget } from 'three'
import { EXRExporter, ZIP_COMPRESSION } from 'three/addons/exporters/EXRExporter.js'

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { passRefs } from './Effects'
import { CameraPass } from './CameraPass'
import { drawAnnotations, needsDepth, trackSample, type Annotation, type DepthMap, type TrackSample } from './annotations'
import { encodePNG16, toImageData } from './encoders'
import { PIECE_MARGIN, PieceRenderer, slotBytes, type Piece } from './pieceRender'
import { getBody, RESOLUTIONS } from '../lib/bodies'
import { LOG_FORMATS } from '../lib/color'
import { encodeProres, freeName, keepAwake, nativePickDirectory, writeBytes } from '../lib/native'
import { safeName } from '../lib/safeName'
import { Credits, creditRows } from '../lib/credits'
import { tileMemory } from './tileMemory'
import * as NE from './nativeExport'
import { resetTrafficLibrary } from './nativeTraffic'

export type ExportFormat = 'mp4' | 'mp4-log' | 'mov' | 'mov-log' | 'png8' | 'png16-log' | 'exr' | 'jpg'

/** formats that can carry the separate labels pass */
export const hasLabelPass = (f: ExportFormat): boolean => f !== 'mp4' && f !== 'mp4-log' && f !== 'jpg'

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
  /** MP4 only; default 'high' */
  videoQuality?: VideoQuality
  /** render one frame at `start` to a single image file */
  still?: boolean
  directory?: FileSystemDirectoryHandle
  outputName?: string
  /** draw every frame in n x n pieces from the start (otherwise only once the view doesn't fit in the tile cache) */
  pieces?: number
  /** 'engine': render through the native engine (nativeExport.ts); default the browser renderer */
  renderer?: 'browser' | 'engine'
  /** testing: draw only these regions of the frame (pixels, top-left origin), the rest stays empty */
  onlyRegions?: { x: number; y: number; w: number; h: number }[]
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

// A hidden or minimised window gets no animation frames and throttled
// timers (one per second, then one per minute). The tile renderer runs its
// download and parse queues from animation frames, so a long export stalled
// the moment the window was minimised. During export the queues and the
// exporter's own waits run from a worker's timer and a message channel,
// which the browser doesn't throttle.
let timerWorker: Worker | null = null
const timerWaits = new Map<number, () => void>()
let timerSeq = 0
function workerSleep(ms: number): Promise<void> {
  if (timerWorker == null) {
    const src = 'onmessage = e => setTimeout(() => postMessage(e.data.id), e.data.ms)'
    timerWorker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
    timerWorker.onmessage = (e: MessageEvent<number>) => { const r = timerWaits.get(e.data); timerWaits.delete(e.data); r?.() }
  }
  const id = ++timerSeq
  return new Promise(resolve => { timerWaits.set(id, resolve); timerWorker!.postMessage({ id, ms }) })
}
const sleep = (ms: number): Promise<void> => workerSleep(ms)

/**
 * The page's own setTimeout, run from that worker until the returned function is called. three.js waits for every
 * picture it reads back with one, so with the window hidden the window model was too slow: an export started that way
 * had no windows at all, one hidden later took 8.3 s a frame to prepare instead of 2.4 (macOS, HD, 2026-12-25).
 */
const steadyLive = new Set<number>()
let steadySeq = 0
function steadyTimers(): () => void {
  const set = window.setTimeout
  if (steadySeq === 0) {
    // stays: a timer from an export may be cleared after it. Its ids are below 0, never one of the page's own
    const clear = window.clearTimeout
    window.clearTimeout = ((id?: number) => { if (typeof id === 'number' && id < 0) steadyLive.delete(id); else clear.call(window, id) }) as typeof window.clearTimeout
  }
  window.setTimeout = ((f: TimerHandler, ms = 0, ...args: unknown[]) => {
    if (typeof f !== 'function') return set.call(window, f, ms)
    const id = --steadySeq
    steadyLive.add(id)
    void workerSleep(ms).then(() => { if (steadyLive.delete(id)) f(...args) })
    return id
  }) as typeof window.setTimeout
  return () => { window.setTimeout = set }
}

/** Stands in for the animation-frame source of the tile renderer's queues (its "XR session" hook). */
function messageFrames(): { requestAnimationFrame: (cb: () => void) => number; cancelAnimationFrame: (id: number) => void; close: () => void } {
  const ch = new MessageChannel()
  const cbs = new Map<number, () => void>()
  let n = 0
  ch.port1.onmessage = (e: MessageEvent<number>) => { const cb = cbs.get(e.data); if (cb != null) { cbs.delete(e.data); cb() } }
  const restoreTimers = steadyTimers()
  return {
    requestAnimationFrame: cb => { const id = ++n; cbs.set(id, cb); ch.port2.postMessage(id); return id },
    cancelAnimationFrame: id => { cbs.delete(id) },
    close: () => { restoreTimers(); ch.port1.close(); ch.port2.close() },
  }
}

/**
 * MP4 quality: the H.264 quantizer, and Mbit/s for a 4K 24p frame where the encoder only takes a bitrate (macOS).
 * On a 4K night city, 20 is 45 dB from the master at about half the size of 16; 24 is 43 dB at a third.
 */
export type VideoQuality = 'small' | 'high' | 'best'
export const VIDEO_QUALITY: Record<VideoQuality, { label: string; qp: number; mbps: number }> = {
  small: { label: 'Small', qp: 24, mbps: 60 }, high: { label: 'High', qp: 20, mbps: 110 }, best: { label: 'Best', qp: 16, mbps: 200 },
}
function mp4Quality(q: VideoQuality, w: number, h: number, fps: number): Quality {
  const { qp, mbps } = VIDEO_QUALITY[q]
  return new Quality({ quantizer: qp, bitrate: Math.round(mbps * 1e6 * Math.pow(w * h / (3840 * 2160), 0.9) * Math.pow(fps / 24, 0.6)) })
}

/**
 * macOS describes the encoded video as its canvas (sRGB, full range), but the encoder writes limited-range Rec.709: black
 * is 16, white 235. Left like that in the file, players show black as dark grey. Log video keeps its curve untagged, as in a MOV.
 */
function fixColours(meta: EncodedVideoChunkMetadata | undefined, log: boolean): void {
  // Windows (Chromium) really writes full range, and says so in the video itself: its label is right as it is
  if (!/Macintosh/.test(navigator.userAgent) || /Chrome\//.test(navigator.userAgent)) return
  const d = meta?.decoderConfig
  if (d?.colorSpace?.fullRange !== true) return
  d.colorSpace = { primaries: log ? null : 'bt709', transfer: log ? null : 'bt709', matrix: 'bt709', fullRange: false }
}

export async function canEncodeH264(w: number, h: number): Promise<boolean> {
  try { return await canEncodeVideo('avc', { width: w, height: h }) } catch { return false }
}

interface Sink {
  write: (frame: number, px: Float32Array, w: number, h: number) => Promise<void>
  close: () => Promise<void>
  /** the render ended early: keep the finished frames; the file's path, or null */
  abort?: () => Promise<string | null>
  /** the folder the user chose the file in (desktop app) */
  folder?: string
}

/** the playable part of the last export that ended early (the export window names it) */
export const partialVideo: { path: string | null } = { path: null }

// the camera at the frame's own time (no sub-frame offset, jitter or render
// piece): labels are drawn with this, so they sit at the centre of the motion blur
const labelCam = new PerspectiveCamera()
let labelTime = 0
/** the frame's scene depth at half size, for labels hidden behind the scene (read just before encoding) */
let labelDepth: DepthMap | null = null
// frames from the native engine are already 8-bit (and dithered there): no second dither
let exactPixels = false
let labelDepthWanted: Annotation[] = []
labelCam.matrixAutoUpdate = false
labelCam.matrixWorldAutoUpdate = false
function snapLabelCam(): void {
  const c = runtime.camera
  if (c == null) return
  labelTime = runtime.exportTime
  labelCam.matrixWorld.copy(c.matrixWorld)
  labelCam.matrixWorldInverse.copy(c.matrixWorldInverse)
  labelCam.projectionMatrix.copy(c.projectionMatrix)
  labelCam.projectionMatrixInverse.copy(c.projectionMatrixInverse)
}

// 2D track data: each label's anchor and box corners per frame (JSON and CSV), so
// compositors can attach their own graphics in Nuke or After Effects
async function makeSink(opts: ExportOptions, w: number, h: number, fps: number, name: string, credit: () => string): Promise<Sink> {
  const st = getState()
  // sequences and MOV frames go into a folder the user picks; a batch has one for everything. A second render there gets a
  // name of its own: frames an earlier, longer one left would become part of it.
  if (opts.still !== true && opts.format !== 'mp4' && opts.format !== 'mp4-log') opts.directory ??= await pickDirectory()
  if (opts.directory != null) name = await freeName(opts.directory, name, [...outputEnds(opts, fps, (LOG_FORMATS.find(f => f.id === st.project.logFormat) ?? LOG_FORMATS[0]).id), '.track.json'])
  const inner = await makeSinkInner(opts, w, h, fps, name, credit)
  const labels: Annotation[] = (st.project.annotations ?? []).filter(a => a.hidden !== true)
  if (opts.still === true || labels.length === 0 || !(st.project.labelsTrack ?? false)) return inner
  const frames: { frame: number; time: number; labels: TrackSample[] }[] = []
  return {
    abort: inner.abort,
    write: async (frame, px, ww, hh) => {
      const cp = passRefs.current?.camera.params
      frames.push({ frame, time: labelTime, labels: trackSample(labels, labelTime, labelCam, w, h, { distortion: cp?.distortion ?? 0, mumps: cp?.mumps ?? 0, fill: runtime.lensFill }) })
      await inner.write(frame, px, ww, hh)
    },
    close: async () => {
      await inner.close()
      const json = { width: w, height: h, fps, origin: 'top-left, y down, pixels (lens distortion applied)', labels: labels.map(a => ({ id: a.id, text: a.text, sub: a.sub, kind: a.kind })), frames }
      const rows = ['frame,time,id,text,x,y,alpha']
      for (const f of frames) for (const l of f.labels) rows.push([f.frame, f.time.toFixed(4), l.id, JSON.stringify(l.text), l.x ?? '', l.y ?? '', l.alpha].join(','))
      const beside = async (blob: Blob, file: string): Promise<void> => {
        if (inner.folder != null) await writeBytes(`${inner.folder}${file}`, blob)
        else await saveFile(blob, file, opts.directory)
      }
      await beside(new Blob([JSON.stringify(json)], { type: 'application/json' }), `${name}.track.json`)
      await beside(new Blob([rows.join('\n')], { type: 'text/csv' }), `${name}.track.csv`)
    },
  }
}

/** what an export adds to its name, for each file and folder it makes */
function outputEnds(opts: ExportOptions, fps: number, log: string): string[] {
  if (opts.still === true) return [stillEnd(opts, fps, log)]
  switch (opts.format) {
    case 'mp4': return ['.mp4']
    case 'mp4-log': return [`_${log}.mp4`]
    case 'mov': return ['.mov', '.labels.mov', '_mov_frames', '_labels_frames']
    case 'mov-log': return [`_${log}.mov`, '.labels.mov', '_mov_frames', '_labels_frames']
    default: return [`_${opts.format}`]
  }
}
const stillEnd = (opts: ExportOptions, fps: number, log: string): string =>
  `_f${Math.round(opts.start * fps).toString().padStart(5, '0')}${opts.format === 'png16-log' ? `_${log}` : ''}.${opts.format === 'exr' ? 'exr' : opts.format === 'jpg' ? 'jpg' : 'png'}`

async function makeSinkInner(opts: ExportOptions, w: number, h: number, fps: number, name: string, credit: () => string): Promise<Sink> {
  const st = getState()
  const fmt = LOG_FORMATS.find(f => f.id === st.project.logFormat) ?? LOG_FORMATS[0]
  const burn = st.project.burnAttribution
  const pad = (n: number): string => n.toString().padStart(5, '0')
  // labels and building boxes: drawn with the frame's camera (the export has
  // just rendered it) through the camera pass's lens distortion
  const labels: Annotation[] = (st.project.annotations ?? []).filter(a => a.hidden !== true)
  const scenePixels = opts.format === 'exr' || opts.format === 'png16-log' || opts.format === 'mov-log'
  const burnLabels = labels.length > 0 && (st.project.labelsBurn ?? true) && !scenePixels
  const labelPass = labels.length > 0 && ((st.project.labelsPass ?? false) || ((st.project.labelsBurn ?? true) && scenePixels))
  labelDepthWanted = burnLabels || labelPass ? labels : []
  const drawLabels = (ctx: OffscreenCanvasRenderingContext2D): void => {
    const cp = passRefs.current?.camera.params
    drawAnnotations(ctx, w, h, labelCam, { distortion: cp?.distortion ?? 0, mumps: cp?.mumps ?? 0, fill: runtime.lensFill }, labelTime, labels, null, labelDepth, st.project.outlineLook)
  }

  if (opts.still === true) return makeStillSink(opts, w, h, fps, name, credit, burn, fmt, burnLabels ? drawLabels : null)

  if (opts.format === 'mp4' || opts.format === 'mp4-log') {
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d')!
    // asked before the render, and written while it runs
    const dest = await chooseFile(`${name}${opts.format === 'mp4-log' ? `_${fmt.id}` : ''}.mp4`, FILE_KINDS.mp4, opts.directory)
    const out = openMp4(dest, fps)
    const source = new CanvasSource(canvas, { codec: 'avc', quality: mp4Quality(opts.videoQuality ?? 'high', w, h, fps), keyFrameInterval: 1, onEncodedPacket: (p, meta) => { fixColours(meta, opts.format === 'mp4-log'); out.packet(p, meta) } })
    out.output.addVideoTrack(source, { frameRate: fps, maximumPacketCount: Math.max(1, Math.round((opts.end - opts.start) * fps)) + 2 })
    let written = 0
    await out.start()
    await out.output.start()
    return {
      folder: dest.path?.replace(/[^\\/]*$/, ''),
      abort: () => out.abort(written),
      write: async (frame, px) => {
        ctx.putImageData(toImageData(px, w, h, !exactPixels), 0, 0)
        if (burnLabels) drawLabels(ctx)
        if (burn) drawCredit(ctx, credit(), w, h)
        await source.add(frame / fps, 1 / fps)
        written++
      },
      close: out.close,
    }
  }

  // MOV: the frames go as PNGs into a folder beside the file, and FFmpeg (desktop app)
  // encodes them as ProRes 422 HQ; the labels pass, when on, as ProRes 4444 with alpha
  if (opts.format === 'mov' || opts.format === 'mov-log') {
    const dir = opts.directory!
    const base = (dir as unknown as { path?: string }).path
    if (base == null) throw new Error('MOV export runs in the desktop app (FFmpeg writes the ProRes file).')
    const sep = base.includes('\\') ? '\\' : '/'
    const log = opts.format === 'mov-log'
    const framesName = `${name}_mov_frames`, labelsName = `${name}_labels_frames`
    const fdir = await dir.getDirectoryHandle(framesName, { create: true })
    const ldir = labelPass ? await dir.getDirectoryHandle(labelsName, { create: true }) : null
    const put = async (d: FileSystemDirectoryHandle, fname: string, blob: Blob): Promise<void> => {
      const fh = await d.getFileHandle(fname, { create: true })
      const ws = await fh.createWritable()
      await ws.write(blob)
      await ws.close()
    }
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d')!
    const labelCanvas = ldir != null ? new OffscreenCanvas(w, h) : null
    let first = -1
    return {
      write: async (frame, px) => {
        if (first < 0) first = frame
        if (labelCanvas != null && ldir != null) {
          const lc = labelCanvas.getContext('2d')!
          lc.clearRect(0, 0, w, h)
          drawLabels(lc)
          await put(ldir, `${name}.labels.${pad(frame)}.png`, await labelCanvas.convertToBlob({ type: 'image/png' }))
        }
        if (log) {
          await put(fdir, `${name}.${pad(frame)}.png`, await encodePNG16(px, w, h, { Software: 'DCLScape', Description: fmt.name }))
        } else {
          ctx.putImageData(toImageData(px, w, h, !exactPixels), 0, 0)
          if (burnLabels) drawLabels(ctx)
          if (burn) drawCredit(ctx, credit(), w, h)
          await put(fdir, `${name}.${pad(frame)}.png`, await canvas.convertToBlob({ type: 'image/png' }))
        }
      },
      close: async () => {
        if (first < 0) return
        const suffix = log ? `_${fmt.id}` : ''
        await encodeProres({ framesDir: `${base}${sep}${framesName}`, pattern: `${name}.%05d.png`, start: first, fps, out: `${base}${sep}${name}${suffix}.mov`, alpha: false, rec709: !log })
        if (ldir != null) await encodeProres({ framesDir: `${base}${sep}${labelsName}`, pattern: `${name}.labels.%05d.png`, start: first, fps, out: `${base}${sep}${name}.labels.mov`, alpha: true, rec709: true })
      },
    }
  }

  const sub = await opts.directory!.getDirectoryHandle(`${name}_${opts.format}`, { create: true })
  const writeFile = async (fname: string, blob: Blob): Promise<void> => {
    const fh = await sub.getFileHandle(fname, { create: true })
    const ws = await fh.createWritable()
    await ws.write(blob)
    await ws.close()
  }
  // written again at the end: the shot may meet more map providers on its way
  const readme = (): Promise<void> => writeFile('README.txt', new Blob([[
    `DCLScape render: ${name}`,
    `Frames: ${Math.round((opts.end - opts.start) * fps)} @ ${fps} fps, ${w}x${h}`,
    opts.format === 'png16-log' ? `Encoding: ${fmt.name} (16-bit PNG). ${fmt.note}` : opts.format === 'exr' ? 'Encoding: scene-linear, Rec.709 primaries, D65, half-float EXR. 0.18 = middle grey.' : 'Encoding: Rec.709/sRGB display, 8-bit PNG.',
    credit(),
  ].filter(Boolean).join('\n') + (labelPass ? `
Labels: ${name}.labels.#####.png, transparent, the same frames (straight alpha).` : '')], { type: 'text/plain' }))
  await readme()
  // the labels on their own, as transparent PNGs beside the frames
  const labelCanvas = labelPass ? new OffscreenCanvas(w, h) : null
  const writeLabels = async (frame: number): Promise<void> => {
    if (labelCanvas == null) return
    const lc = labelCanvas.getContext('2d')!
    lc.clearRect(0, 0, w, h)
    drawLabels(lc)
    await writeFile(`${name}.labels.${pad(frame)}.png`, await labelCanvas.convertToBlob({ type: 'image/png' }))
  }

  if (opts.format === 'exr') {
    const exporter = new EXRExporter()
    const tgt = CameraPass.createFloatTarget(w, h)
    return {
      write: async (frame, px) => {
        // EXRExporter reads from a render target; upload via a texture copy
        // is avoided by re-reading the encode target directly (see below).
        const labelsDone = writeLabels(frame)
        const data = await exrData(exporter, px, w, h)
        await writeFile(`${name}.${pad(frame)}.exr`, new Blob([data as BlobPart], { type: 'image/x-exr' }))
        await labelsDone
      },
      close: async () => { tgt.dispose(); await readme() },
    }
  }
  if (opts.format === 'png16-log') {
    return {
      write: async (frame, px) => {
        await writeLabels(frame)
        await writeFile(`${name}.${pad(frame)}.png`, await encodePNG16(px, w, h, { Software: 'DCLScape', Description: fmt.name, ...(credit() !== '' ? { Copyright: credit() } : {}) }))
      },
      close: readme,
    }
  }
  // png8
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d')!
  return {
    write: async (frame, px) => {
      await writeLabels(frame)
      ctx.putImageData(toImageData(px, w, h, !exactPixels), 0, 0)
      if (burnLabels) drawLabels(ctx)
      if (burn) drawCredit(ctx, credit(), w, h)
      await writeFile(`${name}.${pad(frame)}.png`, await canvas.convertToBlob({ type: 'image/png' }))
    },
    close: readme,
  }
}

function drawCredit(ctx: OffscreenCanvasRenderingContext2D, credit: string, w: number, h: number): void {
  if (credit === '') return
  const size = Math.max(10, Math.round(h * 0.011))
  ctx.font = `${size}px Helvetica, Arial, sans-serif`
  ctx.textAlign = 'right'
  ctx.textBaseline = 'bottom'
  ctx.fillStyle = 'rgba(255,255,255,0.55)'
  ctx.shadowColor = 'rgba(0,0,0,0.5)'
  ctx.shadowBlur = 2
  // a long list takes more rows in an upright or small picture
  const rows = creditRows(credit, w - 2 * size, s => ctx.measureText(s).width)
  rows.reverse().forEach((r, i) => ctx.fillText(r, w - size, h - size * (0.6 + 1.3 * i)))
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
  json: { desc: 'Track data (JSON)', mime: 'application/json' },
  csv: { desc: 'Track data (CSV)', mime: 'text/csv' },
}

/** the frame as EXR: from the encode target (browser render) or the pixels given (native engine) */
async function exrData(exporter: EXRExporter, px: Float32Array, w: number, h: number): Promise<Uint8Array> {
  if (!exactPixels) return await exporter.parse(runtime.gl!, exportTargets.out!, { type: HalfFloatType, compression: ZIP_COMPRESSION })
  const tex = new DataTexture(px, w, h, RGBAFormat, FloatType)
  return await exporter.parse(tex, { type: HalfFloatType, compression: ZIP_COMPRESSION })
}

/** Single-frame sink: ask where the picture goes, then encode it. */
async function makeStillSink(opts: ExportOptions, w: number, h: number, fps: number, name: string, credit: () => string, burn: boolean, fmt: { id: string; name: string }, drawLabels: ((ctx: OffscreenCanvasRenderingContext2D) => void) | null): Promise<Sink> {
  let blob: Blob | null = null
  const file = name + stillEnd(opts, fps, fmt.id)
  const dest = await chooseFile(file, FILE_KINDS[file.split('.').pop()!], opts.directory)
  return {
    write: async (_frame, px) => {
      if (opts.format === 'exr') {
        const data = await exrData(new EXRExporter(), px, w, h)
        blob = new Blob([data as BlobPart], { type: 'image/x-exr' })
      } else if (opts.format === 'png16-log') {
        blob = await encodePNG16(px, w, h, { Software: 'DCLScape', Description: fmt.name, ...(credit() !== '' ? { Copyright: credit() } : {}) })
      } else {
        const canvas = new OffscreenCanvas(w, h)
        const ctx = canvas.getContext('2d')!
        ctx.putImageData(toImageData(px, w, h, !exactPixels), 0, 0)
        drawLabels?.(ctx)
        if (burn) drawCredit(ctx, credit(), w, h)
        const jpg = opts.format === 'jpg'
        blob = await canvas.convertToBlob(jpg ? { type: 'image/jpeg', quality: 0.95 } : { type: 'image/png' })
      }
    },
    close: async () => { if (blob != null) await writeDest(dest, blob) },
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
  await writeDest(await chooseFile(name, FILE_KINDS[name.split('.').pop()!.toLowerCase()] ?? FILE_KINDS.mp4), blob)
}

const exportTargets: { accum: WebGLRenderTarget | null; out: WebGLRenderTarget | null } = { accum: null, out: null }

export interface ExportProgress {
  frame: number; total: number; stage: string; eta: number; preview?: string; previewNote?: string
  /** the viewport is drawing the frames being recorded: show it in the dialog */
  live?: boolean
  /** the whole progress line, when the stage says more than "stage · frame n / total" (native engine) */
  line?: string
  /** technical detail, shown on hover */
  detail?: string
}

/** the engine's memory limits from Settings (0 = automatic) */
function engineMemory(): { gpu_budget_mb: number; max_ram_mb: number; ram_budget_mb: number } {
  const s = getSettings()
  const ram = Math.max(0, s.renderRamGb), gpu = Math.max(0, s.renderGpuGb)
  return {
    gpu_budget_mb: gpu > 0 ? Math.round(gpu * 1024 * 0.85) : 6000,
    max_ram_mb: Math.round(ram * 1024),
    // decoded tiles kept between frames: at most ~40% of a fixed limit
    ram_budget_mb: ram > 0 ? Math.min(8000, Math.round(ram * 1024 * 0.4)) : 8000,
  }
}

/** "~1 h 52 min left", "~9 min left", "under a minute left" */
export function formatEta(s: number): string {
  if (!(s > 0)) return ''
  if (s < 60) return 'under a minute left'
  const m = Math.ceil(s / 60)
  return m < 60 ? `~${m} min left` : `~${Math.floor(m / 60)} h ${m % 60} min left`
}

/** a duration as "~12 min" / "~1 h 5 min" */
export function formatDuration(s: number): string {
  if (!(s > 0)) return ''
  if (s < 60) return 'under a minute'
  const m = Math.ceil(s / 60)
  return m < 60 ? `~${m} min` : `~${Math.floor(m / 60)} h ${m % 60} min`
}

/**
 * Timings of finished native-engine renders (kept on this computer), so a render can be estimated before
 * it starts: preparing (the app stepping through the shot) per frame, the map download for frame 1, and
 * the engine's time per later frame. Per-frame times scale with pixels x samples.
 */
interface EngineTiming { /** 2 from 0.7.7 */ v?: number; at: number; px: number; samples: number; quality: number; clouds: string; prepPerFrame: number; settle: number; /** null: a still (no later frames) */ perFrame: number | null }
/**
 * The time per later frame, or null when the render had none. Up to 0.7.6 a
 * still recorded its frame 1 (mostly the map download, ~90 s) as the time per
 * later frame when there was no history yet, and later stills copied it: a
 * 48-frame video was then estimated at 1 h 15 min for a 3 min render. Such a
 * record has perFrame equal to its settle time.
 */
const perFrameOf = (t: EngineTiming): number | null => t.perFrame == null || !(t.perFrame > 0) ? null : t.perFrame
const TIMES_KEY = 'dclEngineTimes'
function engineTimes(): EngineTiming[] {
  let v: EngineTiming[]
  try { const j = JSON.parse(localStorage.getItem(TIMES_KEY) ?? '[]'); v = Array.isArray(j) ? j : [] } catch { return [] }
  // Records from before 0.7.7 (no v): a still copied the per-frame time it was
  // estimated with. Trace each value to the oldest record holding it: when that
  // one is a still's frame 1 (perFrame = its settle), every copy is wrong too.
  const bad = new Set<number>()
  for (const t of [...v].reverse()) if (t.v == null && t.perFrame != null && Math.abs(t.perFrame - t.settle) < 1e-6) bad.add(t.perFrame)
  return v.map(t => t.v == null && t.perFrame != null && bad.has(t.perFrame) ? { ...t, perFrame: null } : t)
}
function saveEngineTiming(t: EngineTiming): void {
  try { localStorage.setItem(TIMES_KEY, JSON.stringify([t, ...engineTimes()].slice(0, 20))) } catch { /* storage full or off */ }
}
/** any native-engine render timed on this computer */
export function hasEngineTimes(): boolean { return engineTimes().length > 0 }
export interface EngineEstimate { prepPerFrame: number; settle: number; perFrame: number; total: number }
/**
 * Bytes the native engine may need for its working files, to warn before a render that would run out. The prepared frames
 * took 1 MB per sub-frame and the map up to 16 GB in 1200 frames at 4K; both are gone when the next render starts.
 */
export function engineSpace(w: number, h: number, samples: number, frames: number): number {
  return (Math.min(16, 3 + frames * 0.01 * w * h / (3840 * 2160)) + frames * samples * 0.001) * 1e9
}
/** an estimate from the most alike past render (same map detail and clouds if there is one); null without history */
export function estimateEngine(w: number, h: number, samples: number, quality: number, clouds: string, frames: number): EngineEstimate | null {
  const all = engineTimes()
  const same = all.filter(t => t.quality === quality && t.clouds === clouds)
  const t = same[0] ?? all.find(x => x.quality === quality) ?? all[0]
  if (t == null) return null
  const S = Math.max(1, samples)
  // the time per later frame from the most alike render that had later frames
  const tf = [...same, ...all.filter(x => x.quality === quality), ...all].find(x => perFrameOf(x) != null)
  if (tf == null && frames > 1) return null // only stills so far: no idea of the later frames yet
  const perFrame = tf == null ? 0 : perFrameOf(tf)! * (w * h * S) / Math.max(1, tf.px * tf.samples)
  // preparing steps the viewport once per sub-frame plus a few warm-up steps
  const prepPerFrame = t.prepPerFrame * (S + 4) / (t.samples + 4)
  const settle = t.settle
  return { prepPerFrame, settle, perFrame, total: prepPerFrame * frames + settle + perFrame * Math.max(0, frames - 1) }
}

/** Go to a shot's first frame with the camera's turning speed there, which a rolling shutter shows as lean (else frame 1 has whatever the preview left). */
function enterShot(t: number, fps: number, step: () => void): void {
  const at = t >= 1 / fps ? [t - 1 / fps, t] : [t, t + 1 / fps, t] // stepping back keeps the speed (CameraRig)
  for (const x of at) { runtime.exportTime = x; step() }
}

/** While the map does not answer, an export waits instead of going on with holes in it, this long at most (ms). */
const PATIENCE = 3 * 3600e3
const MAP_AWAY = { stage: 'Waiting for the internet', eta: 0, line: 'No answer from the map. The render goes on as soon as the internet is back' }
/** Waits until the lost tiles are there; `tell` is called about every second. */
async function mapBack(step: () => void, signal: AbortSignal, tell: () => void): Promise<void> {
  const from = performance.now()
  // (each try takes a moment in which the map only looks busy)
  for (let now = from, away = from, told = -Infinity; runtime.tilesBusy() && now - away < 60000; now = performance.now()) {
    if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
    if (runtime.mapAway()) away = now
    if (now - from > PATIENCE) throw new Error('The map has not answered for three hours. Check the internet and render again.')
    if (now - told > 1000) { told = now; tell() }
    step(); await sleep(100)
  }
}

/** Before the first frame: wait for the road heights. Read halfway, the lights' ground map comes out too high and the bottom floors stay dark. */
async function settleGround(step: () => void, signal: AbortSignal): Promise<void> {
  const until = performance.now() + 20000
  runtime.groundSnap = runtime.exportSettling = true
  try {
    let least = Infinity, progressAt = performance.now()
    for (let calm = 0; calm < 14 && performance.now() < until;) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
      step(); await sleep(60)
      const g = groundStatus, un = g.unplaced ?? 0
      // cars in view still without a road height, unless they stopped getting fewer (a gap in the tiles)
      if (un < least) { least = un; progressAt = performance.now() }
      const placing = un > 0 && performance.now() - progressAt < 3000
      calm = runtime.tilesBusy() || placing || g.pending || g.state === 'loading' || g.refining === true || g.shading === true || (g.provisional ?? 0) > 0 || g.hDone < g.hTotal ? 0 : calm + 1
    }
  } finally { runtime.groundSnap = runtime.exportSettling = false }
}

export async function runExport(opts: ExportOptions, onProgress: (p: ExportProgress) => void, signal: AbortSignal): Promise<void> {
  partialVideo.path = null
  opts = { ...opts } // (the folder chosen for this render is noted in it; the caller's settings belong to the project)
  keepAwake(true)
  try {
    await (opts.renderer === 'engine' ? runEngineExport : runBrowserExport)(opts, onProgress, signal)
  } finally { keepAwake(false) }
}

async function runBrowserExport(opts: ExportOptions, onProgress: (p: ExportProgress) => void, signal: AbortSignal): Promise<void> {
  const st = getState()
  const { project } = st
  const medium = getBody(project.bodyId).medium
  const gl = runtime.gl, composer = runtime.composer, handles = r3f.current, passes = passRefs.current
  if (gl == null || composer == null || handles == null || passes == null || runtime.advance == null) throw new Error('Renderer not ready')
  const res = RESOLUTIONS.find(r => r.id === project.resolutionId) ?? RESOLUTIONS[0]
  const { w, h } = res
  const fps = project.fps
  const total = opts.still === true ? 1 : Math.max(1, Math.round((opts.end - opts.start) * fps))
  const name = opts.outputName ?? safeName(project.name, 'dclscape')
  const credits = new Credits()
  credits.add(runtime.attribution, runtime.osmCredit)
  const isLog = opts.format === 'mp4-log' || opts.format === 'mov-log' || opts.format === 'png16-log' || opts.format === 'exr'

  onProgress({ frame: 0, total, stage: 'Choose where to save', eta: 0 })
  const sink = await makeSink(opts, w, h, fps, name, () => credits.line)

  // take over rendering
  const prevSize = handles.getSize()
  const prevDpr = handles.getDpr()
  const prevError = runtime.tiles?.errorTarget ?? 8
  handles.setFrameloop('never')
  handles.setDpr(1)
  handles.setSize(w, h)
  const glass = runtime.glass?.on === true ? runtime.glass : null
  runtime.exportClouds = opts.cloudQuality ?? 'high' // read by Effects when `exporting` flips
  st.setUI({ exporting: true, playing: false })
  runtime.exportMode = true
  if (runtime.tiles != null) runtime.tiles.errorTarget = opts.tileQuality
  // Tile parsing is latency-bound (decode runs off-thread): 5 at a time
  // managed ~12 tiles/s, 64 ~60/s. And only load what the frame shows: no
  // ancestor fallbacks or off-screen siblings (they only smooth camera moves).
  const tq = runtime.tiles as unknown as TilesExportView | null
  const fade = tq?.plugins.find(p => typeof p.fadeDuration === 'number') ?? null
  const prevTiles = tq == null ? null : { jobs: tq.parseQueue.maxJobs, anc: tq.loadAncestors, sib: tq.loadSiblings, fade: fade?.fadeDuration ?? 0, minSize: tq.lruCache.minSize, maxSize: tq.lruCache.maxSize, dl: tq.downloadQueue.maxJobs, dlOrigin: tq.downloadQueue.maxJobsPerOrigin }
  // export in pieces: the whole-frame composite renders must not touch the
  // tile set (a full-frame update would queue every tile of the view)
  const tilesUpdate = tq?.update ?? null
  if (tq != null && tilesUpdate != null) tq.update = () => { if (!(runtime.regionExport && runtime.exportRegion == null)) tilesUpdate.call(tq) }
  const frames = messageFrames()
  Scheduler.setXRSession(frames as unknown as XRSession)
  if (tq != null) {
    tq.parseQueue.maxJobs = 64; tq.loadAncestors = false; tq.loadSiblings = false
    // downloads are latency-bound too: 25 at a time streamed ~75 tiles/s
    // from Google, 128 ~220/s
    tq.downloadQueue.maxJobs = 128
    if (tq.downloadQueue.maxJobsPerOrigin != null) tq.downloadQueue.maxJobsPerOrigin = 128
    // only memory limits a render: at full detail the tileset's index nodes
    // alone pass the cache's 30,000-entry cap (they take a few KB each)
    tq.lruCache.minSize = 200000; tq.lruCache.maxSize = 250000
    // tiles fade in over real time: a piece drawn right after loading would
    // catch them half transparent
    if (fade != null) fade.fadeDuration = 0
    // a new detail setting alone doesn't trigger a tile update (only camera moves do)
    tq.dispatchEvent({ type: 'needs-update' })
  }
  const accum = CameraPass.createFloatTarget(w, h)
  const out = CameraPass.createFloatTarget(w, h)
  exportTargets.accum = accum
  exportTargets.out = out
  const px = new Float32Array(w * h * 4)
  const cam = passes.camera
  const savedMode = cam.params.mode
  let clock = performance.now()
  const step = (dtMs: number): void => { clock += dtMs; runtime.advance!(clock); credits.add(runtime.mapCredits(), runtime.osmCredit) }
  const t0 = performance.now()

  // Export in pieces (see pieceRender.ts): switched on when the whole view
  // doesn't fit in the tile cache at this detail.
  let pieces: Piece[] | null = opts.onlyRegions != null ? opts.onlyRegions.map(r => ({ ...r })) : opts.pieces != null && opts.pieces > 1 ? gridPieces(w, h, opts.pieces) : null
  let pr: PieceRenderer | null = null
  // the camera at the shutter's start and end, so a piece loads the tiles
  // every sub-frame sees (a moving camera sweeps past the piece's edges)
  const shutterCams = [new PerspectiveCamera(), new PerspectiveCamera()]
  const dropShutterCams = (): void => { for (const c of shutterCams) if (tq?.hasCamera(c) === true) tq.deleteCamera(c) }
  const setPiece = (p: Piece | null): void => {
    const c = runtime.camera
    if (p == null) { c?.clearViewOffset(); runtime.exportRegion = null; pr?.endDraw(); dropShutterCams(); return }
    const m = PIECE_MARGIN
    c?.setViewOffset(w, h, p.x - m, p.y - m, p.w + 2 * m, p.h + 2 * m)
    runtime.exportRegion = p
    pr!.beginDraw(p, m)
    tq?.dispatchEvent({ type: 'needs-update' })
  }

  /**
   * Stream tiles for the current view (whole frame or one piece) until they
   * and the traffic on them settle. 'overflow' = the view needs more tile
   * data than the cache holds (the cache refuses tiles and nothing is loading).
   * There is no fixed time limit: at full detail the tileset's index alone
   * takes minutes to stream for a cold view, and a limit cut those renders
   * short with most of the detail missing. 'timeout' = a minute without a
   * single tile arriving.
   */
  // why the last 'overflow' fired, for the error message if pieces can't get small enough
  let overflowWhy = ''
  const cacheNote = (): string => {
    const st = tq?.stats as unknown as { used?: number; inCache?: number; refused?: number } | undefined, lru = tq?.lruCache as unknown as { cachedBytes?: number; maxBytesSize?: number } | undefined
    const cams = (tq as unknown as { cameras?: unknown[] } | null)?.cameras?.length ?? 0
    return `${st?.used ?? '?'} tiles in use, ${st?.inCache ?? '?'} cached, ${Math.round((lru?.cachedBytes ?? 0) / 2 ** 20)} of ${Math.round((lru?.maxBytesSize ?? 0) / 2 ** 20)} MB, ${st?.refused ?? 0} refused, ${cams} cameras`
  }
  // how far over the cache the last overflowing view was (1 = unknown): a
  // piece that needs 6x the cache is cut 3x3 at once instead of quartered,
  // loaded, overflowed and quartered again
  let overflowRatio = 1
  const settle = async (f: number, stuck: number, stage: () => string): Promise<'done' | 'overflow' | 'timeout'> => {
    overflowRatio = 1
    runtime.exportSettling = true
    const settleStart = performance.now()
    let calm = 0
    let lastRender = -Infinity, lastUpdate = -Infinity, updateCost = 0, renderCost = 0, slowUpdates = 0
    // some cars can never be placed (no tile surface under that stretch
    // of road: over water, off the loaded area): wait while placement is
    // still making progress, not until every last one is placed. That
    // wait used to run the full 25 s on every frame.
    let lastUnplaced = Infinity, progressAt = performance.now()
    let refusedSince = -1
    let lastLoaded = -1, loadedAt = performance.now(), awayAt = -Infinity
    // tiles that finished loading since the last check. The queue counters
    // alone can read empty between checks while tiles still arrive: a tile
    // restored from system memory loads within one update, so a view opening
    // up level by level looked settled and was drawn with tiles missing
    let loads = 0, lastLoads = 0
    const onLoad = (): void => { loads++ }
    tq?.addEventListener('load-model', onLoad)
    tq?.addEventListener('load-tileset', onLoad)
    try {
      while (calm < 3) {
        const ld = tq?.stats.loaded ?? 0
        if (ld !== lastLoaded) { lastLoaded = ld; loadedAt = performance.now() }
        if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
        if (runtime.mapAway()) awayAt = performance.now()
        if (performance.now() - Math.max(loadedAt, awayAt) > 60000 || performance.now() - loadedAt > PATIENCE) return 'timeout'
        // Tile parsing needs the main thread, and two things compete with it:
        // a full-size render (~0.4 s at 4K, ~2 s once tens of thousands of
        // tiles are in view) and the tile update, which walks every tile in
        // view (~10 µs each: a second at full detail over a whole 4K view).
        // While tiles stream, render (to refresh traffic and the tile set)
        // at most a fifth of the time and update at most a quarter; the
        // download and parse queues run on their own in between.
        const now = performance.now()
        if (now - lastRender > Math.max(1000, 5 * renderCost) || calm > 0 || !runtime.tilesBusy()) {
          step(1000 / fps)
          lastRender = performance.now()
          renderCost = lastRender - now
        } else if (now - lastUpdate > Math.max(250, 4 * updateCost)) {
          tq?.dispatchEvent({ type: 'needs-update' })
          runtime.tiles?.update()
          lastUpdate = performance.now()
          updateCost = lastUpdate - now
          // a view this big starves parsing however rarely it updates:
          // smaller pieces walk fewer tiles
          slowUpdates = updateCost > 400 && runtime.tilesBusy() ? slowUpdates + 1 : 0
          if (slowUpdates >= 3) { overflowWhy = `tile updates too slow (${Math.round(updateCost)} ms); ${cacheNote()}`; return 'overflow' }
          // Split early: the tile update already knows how many tiles this view
          // wants. Waiting for the cache to fill and refuse first downloaded
          // ~3 GB of tiles for a piece that was split anyway (Tokyo, Ultra 4K:
          // ~45 s lost per oversized piece). Bytes per tile come from what has
          // loaded so far; the wanted count only grows as the tree opens up, so
          // this can't fire on a view that would fit.
          if (tq != null) {
            const s = tq.stats as unknown as { used: number; loaded: number }, lru = tq.lruCache as unknown as { cachedBytes: number; maxBytesSize: number }
            if (s.loaded > 800 && s.used > 4000) {
              // bytes per tile: what has loaded so far, but at least 140 kB,
              // measured on full-detail city views (21k tiles in use filled
              // 2.9 GB). Early in a load most loaded tiles are coarse parents
              // and the average alone said a whole 4K frame of Tokyo would fit.
              // (compressed textures: ~46% of that, measured 1,073 vs 2,330 MB;
              // ~69% with their copy for system memory, 1,573 MB)
              const packed = tileMemory.plugin?.active === true && tileMemory.compress
              const need = s.used * Math.max(lru.cachedBytes / s.loaded, (packed ? (tileMemory.keep ? 0.69 : 0.46) : 1) * 140 * 1024)
              if (need > lru.maxBytesSize * 1.1) {
                overflowWhy = `view needs ~${Math.round(need / 2 ** 20)} MB of tiles; ${cacheNote()}`
                overflowRatio = need / lru.maxBytesSize
                return 'overflow'
              }
            }
          }
        }
        // downloads finish far faster than tiles parse: hold them back while
        // a backlog waits (each holds its file in memory until parsed)
        if (tq != null) {
          const jobs = (tq.stats.parsing ?? 0) > 400 ? 8 : 128
          tq.downloadQueue.maxJobs = jobs
          if (tq.downloadQueue.maxJobsPerOrigin != null) tq.downloadQueue.maxJobsPerOrigin = jobs
        }
        await sleep(50)
        const st = tq?.stats
        // refused: the cache is full of tiles this view uses
        const refused = st != null && st.refused > 0
        // overflow: tiles refused and nothing left loading, or the cache
        // staying full while it refuses (evicting tiles it then needs again)
        if (refused && (!runtime.tilesBusy() || tq!.lruCache.isFull())) {
          if (refusedSince < 0) refusedSince = performance.now()
          else if (performance.now() - refusedSince > (runtime.tilesBusy() ? 5000 : 2000)) { overflowWhy = `tile cache full; ${cacheNote()}`; return 'overflow' }
        } else refusedSince = -1
        // traffic: cars in view are hidden until their road height is measured
        // from the tiles; wait for that too so they don't pop in mid-shot
        // and for heights still moving as finer tiles arrive (capped: a moving
        // camera keeps refining tiles, and that must not stall every frame)
        const un = groundStatus.unplaced ?? 0
        if (un < lastUnplaced || runtime.tilesBusy()) { if (un < lastUnplaced) lastUnplaced = un; progressAt = performance.now() }
        // and road points in view measured while tiles were loading, until re-measured (capped too)
        const placing = runtime.groundTraffic && ((un > stuck && performance.now() - progressAt < 1500) || (groundStatus.refining === true && performance.now() - settleStart < 4000)
          || ((groundStatus.provisional ?? 0) > 0 && !runtime.tilesBusy() && performance.now() - settleStart < 20000))
        const arrived = loads !== lastLoads
        lastLoads = loads
        calm = runtime.tilesBusy() || arrived || refused || placing ? 0 : calm + 1
        if (performance.now() - awayAt < 60000 && performance.now() - loadedAt > 5000) onProgress({ frame: f, total, ...MAP_AWAY })
        else onProgress({ frame: f, total, stage: runtime.tilesBusy() || refused ? stage() : placing ? 'Placing traffic' : 'Settling', eta: 0 })
      }
      return 'done'
    } finally {
      tq?.removeEventListener('load-model', onLoad)
      tq?.removeEventListener('load-tileset', onLoad)
      runtime.exportSettling = false
    }
  }

  try {
    if (glass != null || cityNet.active) {
      // The road heights first. Then the windows (and what they mirror) for the whole shot first, at preview size and detail: at full detail
      // the tiles come and go piece by piece, and windows found on the way would pop in.
      const rw = Math.max(320, Math.round(w / 4))
      if (runtime.tiles != null) runtime.tiles.errorTarget = prevError
      if (tq != null && prevTiles != null) { tq.loadAncestors = prevTiles.anc; tq.loadSiblings = prevTiles.sib }
      handles.setSize(rw, Math.max(180, Math.round(rw * h / w)))
      runtime.exportWarm = true
      cam.outputTarget = null
      runtime.exportTime = opts.start
      await settleGround(() => step(1000 / fps), signal)
      glass?.record()
      for (let f = 0; glass != null && f < total; f++) {
        runtime.exportTime = opts.start + f / fps
        await glass.keep(() => step(1000 / fps), f === 0 ? 60000 : 6000, () => { if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError') }, f === 0 || f === total - 1)
        onProgress({ frame: 0, total, stage: 'Finding windows', eta: 0, line: `Finding windows · frame ${f + 1} / ${total}` })
      }
      await glass?.play(0, gl)
      // back to the start, not with the jump from the shot's end
      enterShot(opts.start, fps, () => step(1000 / fps))
      handles.setSize(w, h)
      if (runtime.tiles != null) runtime.tiles.errorTarget = opts.tileQuality
      if (tq != null) { tq.loadAncestors = false; tq.loadSiblings = false; tq.dispatchEvent({ type: 'needs-update' }) }
    } else enterShot(opts.start, fps, () => step(1000 / fps))
    await sleep(50)
    // cars the previous frame could not place (no surface under them): the
    // next frame doesn't wait for those again
    let stuck = 0
    for (let f = 0; f < total; f++) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
      const t = opts.start + f / fps
      const S = Math.max(1, opts.motionSamples)
      // the real exposure time of this frame (auto/shutter-priority exposure
      // may pick a faster shutter than the nominal angle), so motion blur in
      // the render matches the exposure the HUD shows and the preview uses
      const weave = !opts.still && !isLog && (medium === 2 || medium === 3)
      const fields = weave ? 2 : 1
      const shutter = Math.min(runtime.exposure?.t ?? (project.shutterAngle / 360) / fps, 1 / (fps * fields))
      // the sub-frames across the shutter interval (one per field and sample)
      const subs: { time: number; jitter: [number, number]; parity: number }[] = []
      for (let field = 0; field < fields; field++) {
        const fieldTime = weave ? (field - 0.5) / (2 * fps) : 0
        for (let s = 0; s < S; s++) {
          subs.push({
            time: t + fieldTime + (S > 1 ? (s / (S - 1) - 0.5) * shutter : 0),
            jitter: S > 1 ? [halton(s + 1, 2) - 0.5, halton(s + 1, 3) - 0.5] : [0, 0],
            parity: weave ? field : -1, // field 0 (top lines) is exposed first
          })
        }
      }
      const subDt = 1000 / fps / (S * fields)
      const setSub = (sub: { time: number; jitter: [number, number]; parity: number }): void => {
        runtime.exportTime = sub.time
        ;(runtime as unknown as { jitter?: [number, number] }).jitter = sub.jitter
        cam.params.fieldParity = sub.parity
      }
      const atFrameTime = (): void => {
        runtime.exportTime = t
        ;(runtime as unknown as { jitter?: [number, number] }).jitter = [0, 0]
        cam.params.fieldParity = -1
      }

      // 1. stream tiles for this viewpoint
      cam.accumTarget = null
      cam.outputTarget = out // keep preview off-screen
      atFrameTime()
      runtime.exportWarm = true
      if (pieces == null && opts.waitForTiles) {
        // the first frame loads the whole view from cold (minutes at full
        // detail in 4K); later frames only add what the move reveals
        const r = await settle(f, stuck, () => 'Streaming tiles')
        stuck = groundStatus.unplaced ?? 0
        if (r === 'timeout') throw new Error('Map tile loading stalled for 60 seconds. Please check the map source and retry the export.')
        if (r === 'overflow') {
          // the whole view needs more tile data than fits: from here on the
          // frame is drawn in pieces, each with its own tiles
          pieces = gridPieces(w, h, splitsFor(overflowRatio))
        }
      }

      if (pieces == null) {
        // 2. warm temporal effects at this time
        for (let i = 0; i < opts.warmup; i++) step(1000 / fps)
        await glass?.play(f, gl)
        // auto exposure: frame 0 starts settled (as the paused preview is),
        // then it adapts once per frame in shot time
        runtime.exposureAdaptDt = f === 0 ? Infinity : 1 / fps
        step(1000 / fps)
        step(1000 / fps) // let the meter's async read land
        snapLabelCam()
        runtime.exportWarm = false

        // 3. accumulate sub-frames across the shutter interval
        gl.setRenderTarget(accum)
        gl.setClearColor(0x000000, 0)
        gl.clear(true, false, false)
        cam.accumTarget = accum
        cam.accumWeight = 1 / S
        runtime.exportSubframes = S
        for (const sub of subs) { setSub(sub); step(subDt) }
        cam.params.fieldParity = -1
        cam.accumTarget = null
      } else {
        // 2-3. in pieces: draw every piece's geometry for each sub-frame,
        // then run the effects on the whole frame. Storage for all sub-frames
        // at once would take S x 174 MB at 4K: past ~2 GB the sub-frames go
        // in batches, each loading the pieces' tiles again.
        if (runtime.camera == null || runtime.scene == null) throw new Error('Renderer not ready')
        pr ??= new PieceRenderer(gl, composer, runtime.scene, runtime.camera, w, h)
        runtime.regionExport = true
        // focus moves once per frame, before any piece is drawn (all pieces
        // and the composite must share one lens: focus breathing changes the
        // field of view)
        runtime.focusAdaptDt = f === 0 ? Infinity : 1 / fps
        const perBatch = Math.max(2, Math.floor(2 * 2 ** 30 / slotBytes(w, h)))
        // slot 0: the frame time without jitter (warm-up and metering renders)
        const batches: number[][] = []
        for (let i = 0; i < subs.length;) {
          const n = Math.min(subs.length - i, batches.length === 0 ? perBatch - 1 : perBatch)
          batches.push(Array.from({ length: n }, (_, k) => i + k))
          i += n
        }
        pr.ensureSlots(Math.min(perBatch, subs.length + 1))
        gl.setRenderTarget(accum)
        gl.setClearColor(0x000000, 0)
        gl.clear(true, false, false)
        for (let b = 0; b < batches.length; b++) {
          const batch = batches[b]
          const first = b === 0 ? 1 : 0 // slot of the batch's first sub-frame
          for (let i = 0; i < pieces.length; i++) {
            if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
            const p = pieces[i]
            setPiece(p)
            runtime.exportWarm = true
            if (subs.length > 1 && tq != null && runtime.camera != null) {
              const ends = [subs[0], subs[subs.length - 1]]
              ends.forEach((sub, k) => {
                setSub(sub)
                step(subDt)
                const sc = shutterCams[k]
                sc.copy(runtime.camera!)
                sc.matrixWorld.copy(runtime.camera!.matrixWorld)
                sc.matrixWorldInverse.copy(runtime.camera!.matrixWorldInverse)
                sc.projectionMatrix.copy(runtime.camera!.projectionMatrix)
                sc.projectionMatrixInverse.copy(runtime.camera!.projectionMatrixInverse)
                sc.matrixAutoUpdate = false
                sc.matrixWorldAutoUpdate = false
                if (!tq.hasCamera(sc)) tq.setCamera(sc)
                tq.setResolution(sc, p.w + 2 * PIECE_MARGIN, p.h + 2 * PIECE_MARGIN)
              })
            }
            atFrameTime()
            const label = (): string => `Streaming tiles · piece ${i + 1}/${pieces!.length}${batches.length > 1 ? ` · pass ${b + 1}/${batches.length}` : ''}`
            const r = opts.waitForTiles ? await settle(f, 0, label) : 'done'
            if (r === 'timeout') throw new Error(`Map tile loading stalled on piece ${i + 1} of ${pieces.length}. Please check the map source and retry the export.`)
            if (r === 'overflow') {
              if (p.w < 2 || p.h < 2) throw new Error(`The tile cache cannot hold the smallest render region at the requested map detail (frame ${f + 1}, piece at ${p.x},${p.y}: ${overflowWhy}).`)
              // still too much for the cache: quarter this piece (for every
              // later frame too) and redo it
              pieces.splice(i, 1, ...splitPiece(p, splitsFor(overflowRatio)))
              i--
              continue
            }
            if (b === 0) { step(1000 / fps); pr.store(0, p, PIECE_MARGIN) }
            batch.forEach((si, k) => { setSub(subs[si]); step(subDt); pr!.store(first + k, p, PIECE_MARGIN) })
          }
          setPiece(null)
          runtime.exportWarm = b === 0
          if (b === 0) {
            // warm temporal effects and meter on the whole frame
            atFrameTime()
            pr.beginRestore(0)
            for (let i = 0; i < opts.warmup; i++) step(1000 / fps)
            await glass?.play(f, gl)
            runtime.exposureAdaptDt = f === 0 ? Infinity : 1 / fps
            step(1000 / fps)
            step(1000 / fps)
            snapLabelCam()
            runtime.exportWarm = false
          }
          cam.accumTarget = accum
          cam.accumWeight = 1 / S
          runtime.exportSubframes = S
          batch.forEach((si, k) => { pr!.beginRestore(first + k); setSub(subs[si]); step(subDt) })
          cam.accumTarget = null
          pr.endRestore()
        }
        cam.params.fieldParity = -1
        runtime.regionExport = false
      }

      // 4. encode once
      cam.params.mode = isLog ? 1 : 0
      if (opts.format === 'exr') {
        cam.params.curve = 0
        cam.params.gamut.identity()
      }
      cam.encode(gl, accum, out, !isLog)
      cam.params.mode = savedMode
      gl.readRenderTargetPixels(out, 0, 0, w, h, px)
      labelDepth = needsDepth(labelDepthWanted, labelTime) ? runtime.readDepth(Math.ceil(w / 2), Math.ceil(h / 2)) : null
      await sink.write(f, px, w, h)

      const elapsed = (performance.now() - t0) / 1000
      const eta = (elapsed / (f + 1)) * (total - f - 1)
      onProgress({ frame: f + 1, total, stage: 'Rendering', eta, preview: f % 6 === 0 ? previewURL(px, w, h) : undefined })
    }
    onProgress({ frame: total, total, stage: 'Finalising', eta: 0 })
    await sink.close()
  } catch (e) {
    partialVideo.path = await sink.abort?.().catch(() => null) ?? null
    throw e
  } finally {
    Scheduler.setXRSession(null as unknown as XRSession)
    frames.close()
    setPiece(null)
    dropShutterCams()
    pr?.dispose()
    glass?.stop()
    runtime.regionExport = false
    runtime.focusAdaptDt = 0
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
    if (tq != null && prevTiles != null) {
      tq.parseQueue.maxJobs = prevTiles.jobs; tq.loadAncestors = prevTiles.anc; tq.loadSiblings = prevTiles.sib
      if (tilesUpdate != null) tq.update = tilesUpdate
      tq.lruCache.minSize = prevTiles.minSize; tq.lruCache.maxSize = prevTiles.maxSize
      tq.downloadQueue.maxJobs = prevTiles.dl
      if (prevTiles.dlOrigin != null) tq.downloadQueue.maxJobsPerOrigin = prevTiles.dlOrigin
      if (fade != null) fade.fadeDuration = prevTiles.fade
      tq.dispatchEvent({ type: 'needs-update' })
    }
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

interface TilesExportView {
  parseQueue: { maxJobs: number }
  downloadQueue: { maxJobs: number; maxJobsPerOrigin?: number }
  loadAncestors: boolean
  loadSiblings: boolean
  stats: { refused: number; loaded: number; parsing: number }
  hasCamera: (c: Camera) => boolean
  setCamera: (c: Camera) => boolean
  deleteCamera: (c: Camera) => boolean
  setResolution: (c: Camera, w: number, h: number) => boolean
  lruCache: { isFull: () => boolean; minSize: number; maxSize: number }
  update: () => void
  plugins: { fadeDuration?: number }[]
  dispatchEvent: (e: { type: string }) => void
  addEventListener: (type: string, cb: () => void) => void
  removeEventListener: (type: string, cb: () => void) => void
}

/** The output frame cut into n x n pieces. */
function gridPieces(w: number, h: number, n: number): Piece[] {
  const out: Piece[] = []
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x0 = Math.round(i * w / n), x1 = Math.round((i + 1) * w / n)
    const y0 = Math.round(j * h / n), y1 = Math.round((j + 1) * h / n)
    out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
  }
  return out
}

/** A piece cut into n x n (quarters by default). */
function splitPiece(p: Piece, n = 2): Piece[] {
  return gridPieces(p.w, p.h, n).map(q => ({ x: p.x + q.x, y: p.y + q.y, w: q.w, h: q.h }))
}

/** Cuts per side for a view needing `ratio` times the cache: 2 to 4, with headroom. */
function splitsFor(ratio: number): number {
  return Math.min(4, Math.max(2, Math.ceil(Math.sqrt(ratio * 1.3))))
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

/**
 * Export through the native render engine: the app steps through the shot small and at low map
 * detail, recording what every frame and sub-frame would draw (nativeExport.ts); the engine
 * renders the frames at full size and detail; the app burns in labels and encodes them.
 */
async function runEngineExport(opts: ExportOptions, onProgress: (p: ExportProgress) => void, signal: AbortSignal): Promise<void> {
  const st = getState()
  const { project } = st
  const handles = r3f.current, passes = passRefs.current
  if (runtime.gl == null || handles == null || passes == null || runtime.advance == null || runtime.camera == null || runtime.tiles == null) throw new Error('Renderer not ready')
  const why = NE.engineSupport(opts.format)
  if (why != null) throw new Error(`The native render engine works ${why}.`)
  const port = await NE.enginePort()
  if (port == null) throw new Error('The native render engine is not available.')
  const base = `http://127.0.0.1:${port}`
  // the engine may have just been started: wait for it to listen
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/ping`)).ok) break } catch { /* not up yet */ }
    if (i > 100) throw new Error('The native render engine did not start.')
    await sleep(100)
  }
  const res = RESOLUTIONS.find(r => r.id === project.resolutionId) ?? RESOLUTIONS[0]
  const { w, h } = res
  const fps = project.fps
  const total = opts.still === true ? 1 : Math.max(1, Math.round((opts.end - opts.start) * fps))
  const name = opts.outputName ?? safeName(project.name, 'dclscape')
  const credits = new Credits()
  credits.add(runtime.attribution, runtime.osmCredit)
  onProgress({ frame: 0, total, stage: 'Choose where to save', eta: 0 })
  const sink = await makeSink(opts, w, h, fps, name, () => credits.line)
  const isLog = opts.format === 'mp4-log' || opts.format === 'mov-log' || opts.format === 'png16-log' || opts.format === 'exr'
  const S = Math.max(1, opts.motionSamples)
  const est = estimateEngine(w, h, S, opts.tileQuality, opts.cloudQuality ?? 'high', total)

  // record at a small size with the same shape (the view, lens and exposure match the export)
  const rw = Math.max(320, Math.round(w / 4)), rh = Math.max(180, Math.round(rw * h / w))
  const prevSize = handles.getSize(), prevDpr = handles.getDpr()
  handles.setFrameloop('never')
  handles.setDpr(1)
  handles.setSize(rw, rh)
  runtime.exportClouds = opts.cloudQuality ?? 'high'
  st.setUI({ exporting: true, playing: false })
  runtime.exportMode = true
  const frames = messageFrames()
  Scheduler.setXRSession(frames as unknown as XRSession)
  const cam = passes.camera
  let clock = performance.now()
  const step = (dtMs: number): void => { clock += dtMs; runtime.advance!(clock); credits.add(runtime.mapCredits(), runtime.osmCredit) }
  // while frames are prepared the dialog shows the viewport itself (ExportDialog's live slot)
  const prepNote = 'Recording the move at preview quality. The full render follows.'
  const t0 = performance.now()
  let running = false
  const up = new NE.EngineUploads(base)
  const glass = runtime.glass?.on === true ? runtime.glass : null
  let stopWhy = 'the export ended in the app'
  let failed = false
  try {
    await fetch(`${base}/clear`, { method: 'POST' })
    resetTrafficLibrary() // the uploads (vehicle models among them) are gone: send them again
    const cameras: number[][][] = []
    // field of view and lens shift of every sub-frame: zooms, focus breathing, tilt-shift lenses
    const lenses: number[][][] = []
    const atmosphere: unknown[] = [], looks: unknown[] = []
    const labelCams: { m: number[]; p: number[]; t: number }[] = []
    let vfov = 0, trafficDir: string | null = null, shutterFrac = 0
    glass?.record()
    let unplaceable = 0
    const prepTimes: number[] = [] // when each of the latest frames was ready
    // the first frame waits for the whole view to load: say so, or it looks stuck
    const first = (what: string): void => { onProgress({ frame: 0, total, stage: 'Preparing frames', eta: 0, line: `First frame: ${what}. This can take a minute or two, the rest go faster`, previewNote: prepNote, live: true }) }
    first('loading the map')
    for (let f = 0; f < total; f++) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
      const t = opts.start + f / fps
      const shutter = Math.min(runtime.exposure?.t ?? (project.shutterAngle / 360) / fps, 1 / fps)
      shutterFrac = shutter * fps
      const subs = Array.from({ length: S }, (_, s) => t + (S > 1 ? (s / (S - 1) - 0.5) * shutter : 0))
      runtime.exportTime = t
      cam.params.fieldParity = -1
      runtime.exportWarm = true
      // the map and the traffic on it settle before the first frame is recorded; later frames
      // wait only while tiles are still arriving (preview detail: a few seconds at most)
      const deadline = performance.now() + (f === 0 ? 60000 : 3000)
      do { step(1000 / fps); await sleep(f === 0 ? 100 : 20) } while (runtime.tilesBusy() && performance.now() < deadline)
      if (runtime.mapAway()) await mapBack(() => step(1000 / fps), signal, () => onProgress({ frame: f, total, ...MAP_AWAY }))
      if (f === 0) { first('placing roads and traffic'); await settleGround(() => step(1000 / fps), signal) }
      else {
        // cars that came into view wait for their road's height (they would pop in mid-shot)
        runtime.exportSettling = true
        try {
          const from = performance.now()
          for (let least = Infinity, at = from; (groundStatus.unplaced ?? 0) > unplaceable && performance.now() - at < 600 && performance.now() - from < 3000;) {
            if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
            step(1000 / fps); await sleep(10)
            const un = groundStatus.unplaced ?? 0
            if (un < least) { least = un; at = performance.now() }
          }
        } finally { runtime.exportSettling = false }
      }
      unplaceable = groundStatus.unplaced ?? 0
      // the windows in this view, and what they mirror
      if (f === 0 && glass != null) first('finding windows')
      await glass?.keep(() => step(1000 / fps), f === 0 ? 60000 : 6000, () => { if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError') }, f === 0 || f === total - 1)
      if (f === 0) enterShot(t, fps, () => step(1000 / fps))
      for (let i = 0; i < opts.warmup; i++) step(1000 / fps)
      runtime.exposureAdaptDt = f === 0 ? Infinity : 1 / fps
      step(1000 / fps)
      step(1000 / fps) // let the meter's async read land
      if (f === 0) {
        // the meter reads the frame asynchronously: on frame 0 wait until two reads agree, so the
        // shot's exposure is settled before it is recorded (just after a load it can be a stop off)
        let prev = 0
        for (let i = 0; i < 40; i++) {
          runtime.exposureAdaptDt = Infinity // take each new reading as it is (it used to keep the first one)
          step(1000 / fps)
          await sleep(30)
          const cur = runtime.exposure?.scale ?? 0
          if (prev > 0 && Math.abs(cur / prev - 1) < 0.005) break
          prev = cur
        }
      }
      runtime.exportWarm = false
      const c = runtime.camera as PerspectiveCamera
      c.updateMatrixWorld()
      labelCams.push({ m: Array.from(c.matrixWorld.elements), p: Array.from(c.projectionMatrix.elements), t })
      if (f === 0) vfov = c.getEffectiveFOV()
      atmosphere.push(NE.atmosphereOf(t, fps))
      const look = await NE.lookOf(t, up)
      // log and EXR: the camera's log (or, for EXR, scene-linear) encoding, as half floats
      if (isLog) {
        look.mode = 1
        if (opts.format === 'exr') { look.curve = 0; look.gamut = [1, 0, 0, 0, 1, 0, 0, 0, 1] }
      }
      looks.push(look)
      const subCams: number[][] = [], subLens: number[][] = []
      for (let s = 0; s < S; s++) {
        runtime.exportTime = subs[s]
        step(1000 / fps / S)
        subCams.push(NE.cameraInTiles(runtime.camera as PerspectiveCamera))
        subLens.push(NE.lensOf(runtime.camera as PerspectiveCamera))
        trafficDir = (await up.traffic(f, s)) ?? trafficDir
      }
      cameras.push(subCams)
      lenses.push(subLens)
      // the time left goes by the latest frames: the first one's long wait for the map would count for every frame
      const now = performance.now()
      prepTimes.push(now)
      if (prepTimes.length > 31) prepTimes.shift()
      const perPrep = prepTimes.length > 1 ? (now - prepTimes[0]) / (prepTimes.length - 1) / 1000 : est?.prepPerFrame ?? 0
      const prepEta = perPrep * (total - f - 1)
      const left = est == null ? 0 : prepEta + est.settle + est.perFrame * Math.max(0, total - 1)
      const totalNote = left > 0 ? ` · total ${formatDuration(left)} left` : ''
      onProgress({ frame: f + 1, total, stage: 'Preparing frames', eta: prepEta, line: `Preparing frames · frame ${f + 1} / ${total}${prepEta > 0 ? ` · ${formatEta(prepEta)} in this step` : ''}${totalNote}`, previewNote: prepNote, live: true })
    }
    const cityMaps = await up.cityMaps()
    const precipSeeds = await up.precipSeeds()
    const windows = await up.glass()
    await up.vehicleEnv()
    const path = cameras.map(c => c[Math.floor(c.length / 2)])
    path.push(path[path.length - 1])
    const job = {
      camera: path[0], cameras: path, sub_cameras: cameras, vfov_deg: vfov, lenses, width: w, height: h, error_target: opts.tileQuality,
      frames: total, step: [0, 0, 0], samples: S, shutter: shutterFrac, ...engineMemory(), concurrency: 128, out_dir: '',
      atmosphere, camera_look: looks, glare_assets: up.glareAssets(), city_maps: cityMaps, stars_file: 'embedded', cloud_assets: 'embedded',
      precip_seeds: precipSeeds, glass: windows, traffic: trafficDir == null ? null : { dir: trafficDir },
      label_depth: labelDepthWanted.length > 0 ? [Math.ceil(w / 2), Math.ceil(h / 2)] : null,
      encoded_hdr: isLog,
    }
    const src = project.source
    const auth = src.type === 'ion' ? { ion_token: src.ionToken, ion_asset: src.ionAsset || '2275207' } : { key: src.googleKey }
    const r = await fetch(`${base}/run`, { method: 'POST', body: JSON.stringify({ ...auth, job }) })
    if (!r.ok) throw new Error(`The render engine refused the job: ${await r.text()}`)
    running = true

    // the frames come back in order: labels, credit and encoding as in a browser render
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    const px = new Float32Array(w * h * 4)
    const tr = performance.now()
    const prepSecs = (tr - t0) / 1000
    let tFirst = 0 // when frame 1 (and its map download) was done
    exactPixels = true
    // live render view: the engine writes the frame so far as preview.jpg (at most twice a second)
    let liveURL: string | null = null, liveAt = 0, liveCaption = ''
    let pctFrame = -1, pctMax = 0
    const pollLive = (): void => {
      if (performance.now() - liveAt < 500) return
      liveAt = performance.now()
      void (async () => {
        const [img, cap] = await Promise.all([fetch(`${base}/out/preview.jpg`), fetch(`${base}/out/preview.jpg.txt`)])
        if (!img.ok) return
        if (cap.ok) liveCaption = await cap.text()
        const url = URL.createObjectURL(await img.blob())
        if (liveURL != null) URL.revokeObjectURL(liveURL)
        liveURL = url
      })().catch(() => {})
    }
    for (let f = 0; f < total; f++) {
      const blob = await NE.waitForFrame(base, f, signal, s => {
        pollLive()
        // the engine's status line, e.g. "frame 0 settle: 66s | draw 17654 pending 5151 loading 33 | ..."
        const settling = /settle/.test(s)
        const dm = /draw (\d+) pending (\d+)/.exec(s)
        // after frame 1: the measured time per frame; before: the estimate from past renders
        const perF = f > 1 ? (performance.now() - tFirst) / 1000 / (f - 1) : est?.perFrame ?? 0
        const eta = f > 0 ? perF * (total - f) : est != null ? Math.max(0, est.settle - (performance.now() - tr) / 1000) + est.perFrame * Math.max(0, total - 1) : 0
        let line: string
        if (/no answer from the map/i.test(s)) {
          onProgress({ frame: f, total, ...MAP_AWAY, detail: s, preview: liveURL ?? undefined })
          return
        }
        if (settling && dm != null) {
          // never backwards: the engine finds more tiles to fetch as it goes
          if (f !== pctFrame) { pctFrame = f; pctMax = 0 }
          pctMax = Math.max(pctMax, Math.min(99, Math.floor(100 * +dm[1] / Math.max(1, +dm[1] + +dm[2]))))
          const pct = pctMax
          line = f === 0 ? `Downloading map tiles ${pct}%` : `Loading map detail for frame ${f + 1} / ${total} (${pct}%)`
        } else if (f === 0) line = 'Preparing frame 1 (the first frame takes longest)'
        else line = `Rendering frame ${f + 1} / ${total}`
        if (eta > 0) line += f > 0 ? ` · ${formatEta(eta)}` : ` · total ${formatDuration(eta)} left`
        onProgress({ frame: f, total, stage: `${settling ? 'Streaming tiles' : 'Rendering'} (native engine)`, eta, line, detail: liveCaption !== '' ? `${liveCaption}\n${s}` : s, preview: liveURL ?? undefined })
      }, isLog ? 'f16' : 'png')
      if (isLog) {
        // half floats, rows top-down
        const d = new Uint16Array(await blob.arrayBuffer())
        for (let y = 0; y < h; y++) {
          const so = y * w * 4, dO = (h - 1 - y) * w * 4
          for (let x = 0; x < w * 4; x++) px[dO + x] = DataUtils.fromHalfFloat(d[so + x])
        }
      } else {
        const bmp = await createImageBitmap(blob)
        ctx.drawImage(bmp, 0, 0)
        bmp.close()
        const d = ctx.getImageData(0, 0, w, h).data
        // the sinks take rows bottom-up as floats (as read back from a render target)
        for (let y = 0; y < h; y++) {
          const so = y * w * 4, dO = (h - 1 - y) * w * 4
          for (let x = 0; x < w * 4; x++) px[dO + x] = d[so + x] / 255
        }
      }
      const lc = labelCams[f]
      labelCam.matrixWorld.fromArray(lc.m)
      labelCam.matrixWorldInverse.copy(labelCam.matrixWorld).invert()
      labelCam.projectionMatrix.fromArray(lc.p)
      labelCam.projectionMatrixInverse.copy(labelCam.projectionMatrix).invert()
      labelTime = lc.t
      labelDepth = needsDepth(labelDepthWanted, labelTime) ? await NE.readDepth(base, f, Math.ceil(w / 2), Math.ceil(h / 2)) : null
      credits.add(await NE.readCredits(base))
      await sink.write(f, px, w, h)
      const nm = `frame_${String(f).padStart(4, '0')}`
      void fetch(`${base}/out/${nm}.${isLog ? 'f16' : 'png'}`, { method: 'DELETE' })
      void fetch(`${base}/out/${nm}.depth`, { method: 'DELETE' })
      if (f === 0) tFirst = performance.now()
      const perF = f > 0 ? (performance.now() - tFirst) / 1000 / f : est?.perFrame ?? 0
      const eta = perF * (total - f - 1)
      onProgress({ frame: f + 1, total, stage: 'Rendering (native engine)', eta, line: `Rendered frame ${f + 1} / ${total}${eta > 0 ? ` · ${formatEta(eta)}` : ''}`, preview: f % 6 === 0 ? previewURL(px, w, h) : undefined })
    }
    running = false
    if (tFirst > 0) {
      const now = performance.now()
      saveEngineTiming({
        v: 2, at: Date.now(), px: w * h, samples: S, quality: opts.tileQuality, clouds: opts.cloudQuality ?? 'high',
        prepPerFrame: prepSecs / total, settle: (tFirst - tr) / 1000,
        // a still has no later frames: none recorded (see perFrameOf)
        perFrame: total > 1 ? (now - tFirst) / 1000 / (total - 1) : null,
      })
    }
    onProgress({ frame: total, total, stage: 'Finalising', eta: 0 })
    await sink.close()
  } catch (e) {
    failed = true
    // why the export ended early: sent with the stop request, so the engine's log says who stopped it
    stopWhy = signal.aborted ? 'the user cancelled the export' : `the export failed in the app: ${String((e as Error)?.message ?? e)}`
    partialVideo.path = await sink.abort?.().catch(() => null) ?? null
    throw e
  } finally {
    exactPixels = false
    glass?.stop()
    if (running) await fetch(`${base}/cancel`, { method: 'POST', body: stopWhy }).catch(() => {})
    // what was prepared for the engine can be 20 GB; after an error it stays until the engine starts again, to look into
    if (!failed || signal.aborted) await fetch(`${base}/clear`, { method: 'POST' }).catch(() => {})
    Scheduler.setXRSession(null as unknown as XRSession)
    frames.close()
    cam.params.fieldParity = -1
    runtime.exportMode = false
    runtime.exportWarm = false
    labelDepth = null
    handles.setSize(prevSize.width, prevSize.height)
    handles.setDpr(prevDpr)
    handles.setFrameloop('always')
    getState().setUI({ exporting: false })
    runtime.forceApply = true
  }
}
