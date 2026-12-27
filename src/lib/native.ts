// Desktop (Tauri) file access. In the packaged app files are written through
// a native Save / Choose-folder dialog and a tiny Rust command that receives
// raw bytes (no JSON/base64), so 4K frame sequences stay fast. In a browser
// these helpers return null and callers fall back to the web APIs.

export const isTauri = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** Shows a web page in the normal browser (the desktop app only allows the pages its credits point to). */
export function openLink(url: string): void {
  url = url.replace(/^http:/, 'https:')
  if (!isTauri()) { window.open(url, '_blank', 'noreferrer'); return }
  void import('@tauri-apps/api/core').then(({ invoke }) => invoke('open_link', { url })).catch(e => console.warn('Could not open the page', e))
}

/**
 * Cesium ion's own site in a window of its own, where DCLScape points at what to press (src-tauri/src/ion.rs, desktop
 * app). `onToken` gets the access token once the user copies it there; `answer` says what became of it.
 */
export const cesiumSite = {
  open: async (): Promise<void> => { await (await import('@tauri-apps/api/core')).invoke('ion_open') },
  /** 'connected' closes the window, 'no-map' goes back to adding the map, anything else is shown beside the copy button */
  answer: async (answer: string): Promise<void> => { await (await import('@tauri-apps/api/core')).invoke('ion_answer', { answer }) },
  listen: (onToken: (token: string) => void, onClosed: () => void): (() => void) => {
    let off = false
    const stops: (() => void)[] = []
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      for (const stop of [await listen<string>('ion-token', e => { if (!off) onToken(e.payload) }), await listen('ion-closed', () => { if (!off) onClosed() })]) { if (off) stop(); else stops.push(stop) }
    })
    return () => { off = true; stops.forEach(s => s()) }
  },
}

/** While a render runs, the computer does not go to sleep by itself (the desktop app; the display may). */
export const keepAwake = (on: boolean): void => {
  if (isTauri()) void import('@tauri-apps/api/core').then(({ invoke }) => invoke('keep_awake', { on })).catch(e => console.warn('Could not keep the computer awake', e))
}

/** free bytes where a render keeps its working files (desktop app; null when unknown) */
export async function tempSpace(): Promise<number | null> {
  if (!isTauri()) return null
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<number | null>('temp_space').catch(() => null)
}

export async function writeBytes(path: string, data: Blob | Uint8Array): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  const size = data instanceof Blob ? data.size : data.byteLength
  if (size > PIECE) {
    // big files go over in pieces: one huge message can take the whole web view down
    const part = `${path}.part`
    for (let at = 0; at < size; at += PIECE) {
      const bytes = data instanceof Blob ? new Uint8Array(await data.slice(at, at + PIECE).arrayBuffer()) : data.subarray(at, at + PIECE)
      await writeAt(part, at, bytes, at === 0)
    }
    await finishPart(part, path)
    return
  }
  const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data
  await invoke('write_file', bytes, { headers: { 'x-path': encodeURIComponent(path) } })
}

const PIECE = 8 << 20

/** Write bytes at a position of an unfinished file (.part or .partial.mp4); `fresh` starts it anew. */
export async function writeAt(path: string, at: number, bytes: Uint8Array, fresh: boolean): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  for (let i = 0; i < bytes.byteLength; i += PIECE) {
    await invoke('write_part', bytes.subarray(i, i + PIECE), { headers: { 'x-path': encodeURIComponent(path), 'x-at': String(at + i), 'x-fresh': fresh && i === 0 ? '1' : '0' } })
  }
}
/** The unfinished file is complete: give it its real name (replacing an older file of that name). */
export async function finishPart(part: string, path: string): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('finish_part', { part, path })
}
/** Remove an unfinished file this app wrote. */
export async function dropPart(part: string): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('drop_part', { part })
}

export const abortError = (): Error => { const e = new Error('Cancelled'); e.name = 'AbortError'; return e }

/** Native save dialog + write. Returns false when not running in the app. */
export async function nativeSave(data: Blob, suggestedName: string, filter: { name: string; extensions: string[] }): Promise<boolean> {
  if (!isTauri()) return false
  await nativeSaveAs(data, suggestedName, filter)
  return true
}

export async function nativeSaveAs(data: Blob, suggestedName: string, filter: { name: string; extensions: string[] }): Promise<string> {
  const path = await nativePickSave(suggestedName, filter)
  await writeBytes(path, data)
  return path
}

/** Native save dialog only: the chosen path. */
export async function nativePickSave(suggestedName: string, filter: { name: string; extensions: string[] }): Promise<string> {
  const { save } = await import('@tauri-apps/plugin-dialog')
  const path = await save({ defaultPath: suggestedName, filters: [filter] })
  if (path == null) throw abortError()
  return path
}

/**
 * Native folder picker that quacks like the subset of
 * FileSystemDirectoryHandle the exporter uses (sub-folder + files).
 */
export async function nativePickDirectory(): Promise<FileSystemDirectoryHandle | null> {
  if (!isTauri()) return null
  const { open } = await import('@tauri-apps/plugin-dialog')
  const picked = await open({ directory: true, title: 'Choose export folder' })
  if (picked == null || Array.isArray(picked)) throw abortError()
  const sep = picked.includes('\\') ? '\\' : '/'
  const dirHandle = (base: string): unknown => ({
    kind: 'directory',
    // the folder's absolute path (MOV export hands it to FFmpeg)
    path: base,
    name: base.split(sep).pop(),
    getDirectoryHandle: async (name: string) => dirHandle(`${base}${sep}${name}`),
    getFileHandle: async (name: string) => ({
      kind: 'file',
      name,
      createWritable: async () => {
        const parts: (Blob | Uint8Array | ArrayBuffer | string)[] = []
        return {
          write: async (d: Blob | Uint8Array | ArrayBuffer | string) => { parts.push(d) },
          close: async () => { await writeBytes(`${base}${sep}${name}`, new Blob(parts as BlobPart[])) },
        }
      },
    }),
  })
  return dirHandle(picked) as FileSystemDirectoryHandle
}

/** `name`, or `name_2`, `name_3`…: the first that nothing in the folder is called yet, with any of the endings. */
export async function freeName(dir: FileSystemDirectoryHandle, name: string, ends: string[]): Promise<string> {
  const path = (dir as unknown as { path?: string }).path
  if (path != null) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<string>('free_name', { dir: path, name, ends })
  }
  const taken = async (file: string): Promise<boolean> => {
    // (asking for a folder by a file's name, or the other way round, fails with another error than NotFoundError)
    try { await dir.getFileHandle(file); return true } catch (e) { return (e as Error).name !== 'NotFoundError' }
  }
  for (let i = 1; i < 1000; i++) {
    const n = i === 1 ? name : `${name}_${i}`
    if (!(await Promise.all(ends.map(e => taken(n + e)))).includes(true)) return n
  }
  return name
}

/** Read a file by absolute path (desktop app only). */
export async function readBytes(path: string): Promise<Uint8Array> {
  const { invoke } = await import('@tauri-apps/api/core')
  return new Uint8Array(await invoke<ArrayBuffer>('read_file', { path }))
}

/** Native Open dialog. Returns the chosen path; throws AbortError on cancel. */
export async function nativeOpenPath(title: string, filters: { name: string; extensions: string[] }[]): Promise<string> {
  const { open } = await import('@tauri-apps/plugin-dialog')
  const picked = await open({ title, multiple: false, directory: false, filters })
  if (picked == null || Array.isArray(picked)) throw abortError()
  return picked
}

type ProresHook = (a: { framesDir: string; pattern: string; start: number; fps: number; out: string; alpha: boolean; rec709: boolean }) => Promise<void>
const devHook = (): { encode?: ProresHook; available?: boolean } | null =>
  import.meta.env.DEV ? ((window as unknown as { __dclProres?: { encode?: ProresHook; available?: boolean } }).__dclProres ?? null) : null

/** Whether MOV (ProRes) export can run: the desktop app with FFmpeg. */
export async function ffmpegAvailable(): Promise<boolean> {
  const hook = devHook()
  if (hook != null) return hook.available ?? true
  if (!isTauri()) return false
  const { invoke } = await import('@tauri-apps/api/core')
  return await invoke<boolean>('ffmpeg_available')
}

/** Installs FFmpeg alone (progress as `tools-progress` events). */
export async function installFfmpeg(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('install_ffmpeg')
}

/** Encodes a PNG sequence folder as ProRes (4444 with alpha, else 422 HQ) and removes the folder. */
export async function encodeProres(a: { framesDir: string; pattern: string; start: number; fps: number; out: string; alpha: boolean; rec709: boolean }): Promise<void> {
  const hook = devHook()
  if (hook?.encode != null) { await hook.encode(a); return }
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('encode_prores', a)
}
