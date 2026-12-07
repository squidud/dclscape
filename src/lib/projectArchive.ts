import { invoke } from '@tauri-apps/api/core'
import { parseProduction, serializeProduction } from '../state/production'
import type { Production, SplatPlacement } from '../state/store'

const magic = 'DCLPACK1'
const maxManifest = 16 * 1024 * 1024
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
type Entry = { id: string; size: number; sha256: string }
type Manifest = { document: string; assets: Entry[] }

const sha256 = async (bytes: ArrayBuffer): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('')

function usedScans(production: Production): Set<string> {
  const ids = [...(production.captures ?? []), ...production.shots.flatMap(shot => shot.project.source.splat ?? [])]
    .flatMap(splat => splat.captureId == null ? [] : [splat.captureId])
  return new Set(ids)
}

export async function packProject(production: Production): Promise<Blob> {
  const assets: Entry[] = []
  const chunks: Blob[] = []
  for (const id of usedScans(production)) {
    const bytes = await invoke<ArrayBuffer>('read_capture', { id })
    assets.push({ id, size: bytes.byteLength, sha256: await sha256(bytes) })
    chunks.push(new Blob([bytes]))
  }
  const manifest = new TextEncoder().encode(JSON.stringify({ document: serializeProduction(production), assets }))
  if (manifest.byteLength > maxManifest) throw new Error('The project manifest is too large')
  const header = new ArrayBuffer(12)
  new Uint8Array(header).set(new TextEncoder().encode(magic))
  new DataView(header).setUint32(8, manifest.byteLength, true)
  return new Blob([header, manifest, ...chunks], { type: 'application/octet-stream' })
}

export async function unpackProject(file: Blob): Promise<Production> {
  const header = await file.slice(0, 12).arrayBuffer()
  const decode = new TextDecoder()
  if (header.byteLength !== 12 || decode.decode(header.slice(0, 8)) !== magic) throw new Error('Invalid DCLScape archive')
  const length = new DataView(header).getUint32(8, true)
  if (length === 0 || length > maxManifest || length > file.size - 12) throw new Error('Invalid archive manifest length')
  const manifest = JSON.parse(await file.slice(12, 12 + length).text()) as Manifest
  const production = parseProduction(manifest.document)
  const expected = usedScans(production)
  let offset = 12 + length
  const entries = new Map<string, Blob>()
  if (!Array.isArray(manifest.assets)) throw new Error('Invalid archive asset table')
  for (const entry of manifest.assets) {
    if (!uuid.test(entry.id) || !expected.delete(entry.id) || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > file.size - offset)
      throw new Error('Invalid archive scan entry')
    const blob = file.slice(offset, offset += entry.size)
    if (await sha256(await blob.arrayBuffer()) !== entry.sha256) throw new Error('A scan in this archive is damaged')
    entries.set(entry.id, blob)
  }
  if (expected.size || offset !== file.size) throw new Error('The archive is incomplete')
  const ids = new Map<string, string>()
  for (const [id, blob] of entries) {
    const replacement = crypto.randomUUID()
    await invoke('store_capture', await blob.arrayBuffer(), { headers: { 'x-capture-id': replacement } })
    ids.set(id, replacement)
  }
  const remap = (s: SplatPlacement): SplatPlacement => s.captureId == null ? s : { ...s, captureId: ids.get(s.captureId) }
  return {
    ...production,
    captures: production.captures?.map(remap),
    shots: production.shots.map(shot => {
      const source = shot.project.source
      return { ...shot, project: { ...shot.project, source: { ...source, splat: source.splat == null ? null : remap(source.splat) } } }
    }),
  }
}
