// Offline renderer. The app takes over its own render loop, steps through the shot small and at low
// map detail, and records what every frame and motion-blur sub-frame would draw (nativeExport.ts).
// The native engine renders those frames at full size and full map detail; here they get labels and
// credits, and are written as a video, a sequence or a still.

import { getSettings } from '../state/settings'
import { CanvasSource, Quality, canEncodeVideo } from 'mediabunny'
import { chooseFile, openMp4, writeDest } from './videoOut'
import { groundStatus } from './GroundTraffic'
import { Scheduler } from '3d-tiles-renderer/core'
import { DataTexture, DataUtils, FloatType, HalfFloatType, RGBAFormat, PerspectiveCamera } from 'three'
import { EXRExporter, ZIP_COMPRESSION } from 'three/addons/exporters/EXRExporter.js'

import { getState } from '../state/store'
import { runtime } from '../state/runtime'
import { passRefs } from './Effects'
import { drawAnnotations, needsDepth, trackSample, type Annotation, type DepthMap, type TrackSample } from './annotations'
import { encodePNG16, toImageData } from './encoders'
import { RESOLUTIONS } from '../lib/bodies'
import { LOG_FORMATS } from '../lib/color'
import { encodeProres, freeName, keepAwake, nativePickDirectory, writeBytes } from '../lib/native'
import { safeName } from '../lib/safeName'
import { Credits, creditRows } from '../lib/credits'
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
}

export interface R3FHandles {
  setFrameloop: (f: 'always' | 'demand' | 'never') => void
  setSize: (w: number, h: number) => void
  setDpr: (d: number) => void
  getSize: () => { width: number; height: number }
  getDpr: () => number
}
export const r3f: { current: R3FHandles | null } = { current: null }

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

// the camera at the frame's own time (no sub-frame offset): labels are drawn with this, so they sit at the centre of the motion blur
const labelCam = new PerspectiveCamera()
let labelTime = 0
/** the frame's scene depth at half size, for labels hidden behind the scene (read just before encoding) */
let labelDepth: DepthMap | null = null
let labelDepthWanted: Annotation[] = []
labelCam.matrixAutoUpdate = false
labelCam.matrixWorldAutoUpdate = false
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
        ctx.putImageData(toImageData(px, w, h), 0, 0)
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
          ctx.putImageData(toImageData(px, w, h), 0, 0)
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
    return {
      write: async (frame, px) => {
        const labelsDone = writeLabels(frame)
        const data = await exrData(exporter, px, w, h)
        await writeFile(`${name}.${pad(frame)}.exr`, new Blob([data as BlobPart], { type: 'image/x-exr' }))
        await labelsDone
      },
      close: readme,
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
      ctx.putImageData(toImageData(px, w, h), 0, 0)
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
  if (w.showDirectoryPicker == null) throw new Error('This needs the desktop app: folders cannot be written from here.')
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

async function exrData(exporter: EXRExporter, px: Float32Array, w: number, h: number): Promise<Uint8Array> {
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
        ctx.putImageData(toImageData(px, w, h), 0, 0)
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
    await render(opts, onProgress, signal)
  } finally { keepAwake(false) }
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

async function render(opts: ExportOptions, onProgress: (p: ExportProgress) => void, signal: AbortSignal): Promise<void> {
  const st = getState()
  const { project } = st
  const handles = r3f.current, passes = passRefs.current
  if (runtime.gl == null || handles == null || passes == null || runtime.advance == null || runtime.camera == null || runtime.tiles == null) throw new Error('Renderer not ready')
  const why = NE.whyNoRender()
  if (why != null) throw new Error(why)
  const port = await NE.enginePort()
  if (port == null) throw new Error('The render engine is not available.')
  const base = `http://127.0.0.1:${port}`
  // the engine may have just been started: wait for it to listen
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/ping`)).ok) break } catch { /* not up yet */ }
    if (i > 100) throw new Error('The render engine did not start.')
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
      const ends = f === 0 || f === total - 1
      await glass?.keep(() => step(1000 / fps), f === 0 ? 60000 : 6000, () => { if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError') }, ends, ends || f % Math.max(1, Math.round(fps / 10)) === 0)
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
        runtime.exportUnseen = true
        try { step(1000 / fps / S) } finally { runtime.exportUnseen = false }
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

    // the frames come back in order: labels, credit and encoding
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    const px = new Float32Array(w * h * 4)
    const tr = performance.now()
    const prepSecs = (tr - t0) / 1000
    let tFirst = 0 // when frame 1 (and its map download) was done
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
        onProgress({ frame: f, total, stage: `${settling ? 'Streaming tiles' : 'Rendering'}`, eta, line, detail: liveCaption !== '' ? `${liveCaption}\n${s}` : s, preview: liveURL ?? undefined })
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
      onProgress({ frame: f + 1, total, stage: 'Rendering', eta, line: `Rendered frame ${f + 1} / ${total}${eta > 0 ? ` · ${formatEta(eta)}` : ''}`, preview: f % 6 === 0 ? previewURL(px, w, h) : undefined })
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
    glass?.stop()
    if (running) await fetch(`${base}/cancel`, { method: 'POST', body: stopWhy }).catch(() => {})
    // what was prepared for the engine can be 20 GB; after an error it stays until the engine starts again, to look into
    if (!failed || signal.aborted) await fetch(`${base}/clear`, { method: 'POST' }).catch(() => {})
    Scheduler.setXRSession(null as unknown as XRSession)
    frames.close()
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
