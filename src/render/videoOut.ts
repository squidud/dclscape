// Where a finished picture or video goes. It is chosen before the render starts, and an MP4 is written to disk while it
// renders, so a crash hours in still leaves a video that plays (<name>.partial.mp4), and the whole file never has to fit
// in the web view's memory (handing a long 4K video over in one piece took the web view down).
import { BufferTarget, EncodedVideoPacketSource, Mp4OutputFormat, Output, StreamTarget, type EncodedPacket, type StreamTargetChunk } from 'mediabunny'
import { abortError, dropPart, finishPart, isTauri, nativePickSave, writeAt, writeBytes } from '../lib/native'

export interface FileKind { desc: string; mime: string }
/** a chosen file: by path (desktop app), by handle (Chromium), or neither (it is offered as a download at the end) */
export interface Dest { name: string; path?: string; handle?: FileSystemFileHandle }

export async function chooseFile(name: string, kind: FileKind, directory?: FileSystemDirectoryHandle): Promise<Dest> {
  const ext = name.split('.').pop()!.toLowerCase()
  if (directory != null) {
    const base = (directory as unknown as { path?: string }).path
    if (base != null) return { name, path: `${base}${base.includes('\\') ? '\\' : '/'}${name}` }
    return { name, handle: await directory.getFileHandle(name, { create: true }) }
  }
  if (isTauri()) return { name, path: await nativePickSave(name, { name: kind.desc, extensions: [ext] }) }
  const w = window as unknown as { showSaveFilePicker?: (o?: object) => Promise<FileSystemFileHandle> }
  if (w.showSaveFilePicker != null) {
    try {
      return { name, handle: await w.showSaveFilePicker({ suggestedName: name, types: [{ description: kind.desc, accept: { [kind.mime]: [`.${ext}`] } }] }) }
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw abortError()
    }
  }
  return { name }
}

export async function writeDest(d: Dest, blob: Blob): Promise<void> {
  if (d.path != null) { await writeBytes(d.path, blob); return }
  if (d.handle != null) {
    const ws = await d.handle.createWritable()
    await ws.write(blob)
    await ws.close()
    return
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = d.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10000)
}

/** a file written in order of arrival at any position; it only appears on disk with its first real contents, not for the few bytes every video starts with */
function fileStream(path: string, state: { made: boolean }): WritableStream<StreamTargetChunk> {
  let held: StreamTargetChunk[] = []
  const put = async (c: StreamTargetChunk): Promise<void> => { const fresh = !state.made; state.made = true; await writeAt(path, c.position, c.data, fresh) }
  return new WritableStream({
    write: async c => {
      if (!state.made && c.data.byteLength < 256) { held.push(c); return }
      for (const h of held) await put(h)
      held = []
      await put(c)
    },
    close: async () => { for (const h of held) await put(h) },
  })
}

export interface Mp4Out {
  output: Output
  /** give every encoded packet here (CanvasSource's onEncodedPacket) */
  packet: (p: EncodedPacket, meta: EncodedVideoChunkMetadata | undefined) => void
  /** before the output starts */
  start: () => Promise<void>
  close: () => Promise<void>
  /** the render ended early: keep what is finished as a playable file; its path, or null when there is nothing */
  abort: (frames: number) => Promise<string | null>
}

export function openMp4(d: Dest, fps: number): Mp4Out {
  if (d.path == null) {
    if (d.handle == null) {
      const target = new BufferTarget()
      const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target })
      return {
        output, packet: () => {}, start: async () => {},
        close: async () => { await output.finalize(); await writeDest(d, new Blob([target.buffer!], { type: 'video/mp4' })) },
        abort: async () => { await output.cancel(); return null },
      }
    }
    // the dev page keeps an unfinished file to itself until it is closed: nothing to rescue there
    let ws: FileSystemWritableFileStream | null = null
    const handle = d.handle
    const stream = new WritableStream<StreamTargetChunk>({
      write: async c => { ws ??= await handle.createWritable(); await ws.write(c as unknown as FileSystemWriteChunkType) },
      close: async () => { await ws?.close() },
      abort: async () => { await ws?.abort() },
    })
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'reserve' }), target: new StreamTarget(stream, { chunked: true }) })
    return { output, packet: () => {}, start: async () => {}, close: async () => { await output.finalize() }, abort: async () => { await output.cancel(); return null } }
  }
  const path = d.path, part = `${path}.part`, rescue = `${path.replace(/\.mp4$/i, '')}.partial.mp4`
  const a = { made: false }, b = { made: false }
  // the real file, and beside it the same packets in one-second pieces that each play on their own
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'reserve' }), target: new StreamTarget(fileStream(part, a), { chunked: true, chunkSize: 4 << 20 }) })
  const side = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 1 }), target: new StreamTarget(fileStream(rescue, b)) })
  const track = new EncodedVideoPacketSource('avc')
  side.addVideoTrack(track, { frameRate: fps })
  let sideFailed = false
  let queue: Promise<unknown> = Promise.resolve()
  const quiet = async (f: () => Promise<unknown>): Promise<void> => { try { await f() } catch { /* the rescue copy must never stop the render */ } }
  return {
    output,
    packet: (p, meta) => { queue = queue.then(async () => { if (!sideFailed) await track.add(p, meta) }).catch(() => { sideFailed = true }) },
    start: () => side.start(),
    close: async () => {
      await output.finalize()
      await finishPart(part, path)
      await queue
      await quiet(() => side.cancel())
      if (b.made) await quiet(() => dropPart(rescue))
    },
    abort: async frames => {
      await queue
      let whole = false
      if (frames > 0) await quiet(async () => { await output.finalize(); whole = true })
      else await quiet(() => output.cancel())
      if (whole) {
        // every finished frame, as a normal file
        await quiet(() => side.cancel())
        try { await finishPart(part, rescue); return rescue } catch { /* keep the pieces instead */ }
      } else if (frames > 0) await quiet(() => side.finalize())
      else await quiet(() => side.cancel())
      if (a.made) await quiet(() => dropPart(part))
      if (frames === 0 && b.made) { await quiet(() => dropPart(rescue)); return null }
      return b.made ? rescue : null
    },
  }
}
