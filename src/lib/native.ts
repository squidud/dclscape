// Desktop (Tauri) file access. In the packaged app files are written through
// a native Save / Choose-folder dialog and a tiny Rust command that receives
// raw bytes (no JSON/base64), so 4K frame sequences stay fast. In a browser
// these helpers return null and callers fall back to the web APIs.

export const isTauri = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export async function writeBytes(path: string, data: Blob | Uint8Array): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data
  await invoke('write_file', bytes, { headers: { 'x-path': encodeURIComponent(path) } })
}

const abort = (): Error => { const e = new Error('Cancelled'); e.name = 'AbortError'; return e }

/** Native save dialog + write. Returns false when not running in the app. */
export async function nativeSave(data: Blob, suggestedName: string, filter: { name: string; extensions: string[] }): Promise<boolean> {
  if (!isTauri()) return false
  await nativeSaveAs(data, suggestedName, filter)
  return true
}

export async function nativeSaveAs(data: Blob, suggestedName: string, filter: { name: string; extensions: string[] }): Promise<string> {
  const { save } = await import('@tauri-apps/plugin-dialog')
  const path = await save({ defaultPath: suggestedName, filters: [filter] })
  if (path == null) throw abort()
  await writeBytes(path, data)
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
  if (picked == null || Array.isArray(picked)) throw abort()
  const sep = picked.includes('\\') ? '\\' : '/'
  const dirHandle = (base: string): unknown => ({
    kind: 'directory',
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

/** Read a file by absolute path (desktop app only). */
export async function readBytes(path: string): Promise<Uint8Array> {
  const { invoke } = await import('@tauri-apps/api/core')
  return new Uint8Array(await invoke<ArrayBuffer>('read_file', { path }))
}

/** Native Open dialog. Returns the chosen path; throws AbortError on cancel. */
export async function nativeOpenPath(title: string, filters: { name: string; extensions: string[] }[]): Promise<string> {
  const { open } = await import('@tauri-apps/plugin-dialog')
  const picked = await open({ title, multiple: false, directory: false, filters })
  if (picked == null || Array.isArray(picked)) throw abort()
  return picked
}
