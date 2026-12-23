import { useFrame, useThree } from '@react-three/fiber'
import type { TilesRenderer as TilesRendererImpl } from '3d-tiles-renderer'
import {
  CesiumIonAuthPlugin,
  GLTFExtensionsPlugin,
  GoogleCloudAuthPlugin,
  TileCompressionPlugin,
  TilesFadePlugin,
  UpdateOnChangePlugin,
} from '3d-tiles-renderer/plugins'
import { TilesPlugin, TilesRenderer } from '3d-tiles-renderer/r3f'
import { SparkRenderer, SplatMesh, dyno } from '@sparkjsdev/spark'
import { useEffect, useMemo, useRef, useState, type FC } from 'react'
import { BufferGeometry, Matrix4, Mesh, Vector3, type Object3D, type PerspectiveCamera } from 'three'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js'

import { getState, useStore } from '../state/store'
import { runtime } from '../state/runtime'
import { geoToECEF } from '../lib/geo'
import { scanRotation } from '../lib/scanRegistration'
import { alignScanWithMap } from './scanFit'
import { TileMemoryPlugin } from './tileMemory'

export const LIGHTING_MASK_LAYER = 10

const CREASE_ARGS = [{ creaseAngle: Math.PI / 6 }]
const dracoLoader = new DRACOLoader()
dracoLoader.setDecoderPath('/draco/')

/**
 * Google tiles hang thin vertical "skirts" from their edges to hide cracks
 * between neighbouring tiles. They carry the edge texels, so they look like the
 * surface, but their geometric normal is horizontal, and the atmosphere's sun
 * lighting shades them like walls: dark stepped dashes along every tile border,
 * worst on flat water seen at a low angle.
 *
 * A skirt is a short (< 3 m) face hanging exactly along the local vertical
 * (|n·up| < 0.005) with a lower vertex that touches nothing but other plumb
 * faces: it hangs free. Real walls (modelled buildings, ship hulls, containers
 * are often exactly plumb too) meet the ground, the water or a roof at both ends
 * and are left alone. UV-degenerate faces (top and bottom share a texel) are
 * skirts too, and so are plumb risers under 1.5 m. Each skirt vertex gets the normal of the surface vertex it hangs
 * from (same UV), or the local up direction.
 *
 * `up` is the geodetic vertical at the mesh, in the mesh's own frame.
 */
function fixSkirtNormals(geo: BufferGeometry, up: Vector3): void {
  const pos = geo.getAttribute('position'), nor = geo.getAttribute('normal'), uv = geo.getAttribute('uv')
  if (pos == null || nor == null || uv == null || geo.index != null) return
  const tris = pos.count / 3
  // weld by position (1 mm)
  const ids = new Map<string, number>()
  const vid = new Uint32Array(pos.count)
  const hgt = new Float64Array(pos.count)
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
    const k = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`
    let id = ids.get(k)
    if (id == null) { id = ids.size; ids.set(k, id) }
    vid[i] = id
    hgt[i] = x * up.x + y * up.y + z * up.z
  }
  const plumb = new Uint8Array(tris)
  const degen = new Uint8Array(tris)
  const anchored = new Uint8Array(ids.size) // vertex touches a non-plumb face
  for (let t = 0; t < tris; t++) {
    const a = t * 3, b = a + 1, c = a + 2
    const px = pos.getX(b) - pos.getX(a), py = pos.getY(b) - pos.getY(a), pz = pos.getZ(b) - pos.getZ(a)
    const qx = pos.getX(c) - pos.getX(a), qy = pos.getY(c) - pos.getY(a), qz = pos.getZ(c) - pos.getZ(a)
    const nx = py * qz - pz * qy, ny = pz * qx - px * qz, nz = px * qy - py * qx
    const nl = Math.hypot(nx, ny, nz)
    plumb[t] = nl > 0 && Math.abs((nx * up.x + ny * up.y + nz * up.z) / nl) < 0.005 ? 1 : 0
    const ux = uv.getX(b) - uv.getX(a), uy = uv.getY(b) - uv.getY(a), vx = uv.getX(c) - uv.getX(a), vy = uv.getY(c) - uv.getY(a)
    degen[t] = nl > 0 && Math.abs(ux * vy - vx * uy) < 1e-10 ? 1 : 0
    if (plumb[t] === 0 && degen[t] === 0) { anchored[vid[a]] = 1; anchored[vid[b]] = 1; anchored[vid[c]] = 1 }
  }
  const skirt = new Uint8Array(tris)
  const byUv = new Map<string, [number, number, number]>()
  let any = false
  const key = (i: number): string => `${uv.getX(i).toFixed(6)},${uv.getY(i).toFixed(6)}`
  for (let t = 0; t < tris; t++) {
    const a = t * 3, b = a + 1, c = a + 2
    let isSkirt = degen[t] === 1
    if (!isSkirt && plumb[t] === 1) {
      const top = Math.max(hgt[a], hgt[b], hgt[c]), bot = Math.min(hgt[a], hgt[b], hgt[c])
      // low risers between surface patches at slightly different heights (the
      // "staircase" across water, up to ~1 m) shade as the surface too; a curb
      // or low wall loses only its faint side shading
      if (top - bot < 1.5) isSkirt = true
      else if (top - bot < 3) for (const i of [a, b, c]) if (anchored[vid[i]] === 0 && hgt[i] < top - 0.05) isSkirt = true
    }
    if (isSkirt) { skirt[t] = 1; any = true; continue }
    for (const i of [a, b, c]) byUv.set(key(i), [nor.getX(i), nor.getY(i), nor.getZ(i)])
  }
  if (!any) return
  for (let t = 0; t < tris; t++) {
    if (skirt[t] === 0) continue
    for (let i = t * 3; i < t * 3 + 3; i++) {
      const n = byUv.get(key(i))
      if (n != null) nor.setXYZ(i, n[0], n[1], n[2])
      else nor.setXYZ(i, up.x, up.y, up.z)
    }
  }
  nor.needsUpdate = true
}

const _c = new Vector3(), _up = new Vector3(), _inv = new Matrix4()
/** geodetic (WGS84) up at the centre of a tile mesh, in the mesh's local frame */
function localUp(mesh: Mesh): Vector3 {
  mesh.geometry.computeBoundingBox()
  mesh.geometry.boundingBox!.getCenter(_c).applyMatrix4(mesh.matrixWorld)
  // tiles.group is the ECEF frame (identity), so the tile's own world matrix is ECEF
  _up.set(_c.x / 6378137 ** 2, _c.y / 6378137 ** 2, _c.z / 6356752.314245 ** 2).normalize()
  return _up.transformDirection(_inv.copy(mesh.matrixWorld).invert())
}

// Google's photogrammetry has no normals; the atmosphere's post-process
// lighting needs them. Compute creased normals as each tile arrives.
class CreasedNormalsPlugin {
  priority = -1000
  creaseAngle: number
  constructor(options?: { creaseAngle?: number }) {
    this.creaseAngle = options?.creaseAngle ?? Math.PI / 6
  }
  init(tiles: TilesRendererImpl): void {
    tiles.forEachLoadedModel((scene: Object3D) => this.processTileModel(scene))
  }
  processTileModel(scene: Object3D): Promise<void> {
    scene.updateMatrixWorld(true)
    scene.traverse(object => {
      if (object instanceof Mesh && object.geometry instanceof BufferGeometry && !object.geometry.hasAttribute('normal')) {
        const g = object.geometry
        object.geometry = toCreasedNormals(g, this.creaseAngle)
        fixSkirtNormals(object.geometry, localUp(object))
        g.dispose()
      }
    })
    return Promise.resolve()
  }
}

const Tiles: FC = () => {
  const source = useStore(s => s.project.source)
  const setUI = useStore(s => s.setUI)
  const [tiles, setTiles] = useState<TilesRendererImpl | null>(null)

  useEffect(() => {
    if (tiles == null) return
    runtime.tiles = tiles
    tiles.errorTarget = 8
    // tiles loaded for the sun's shadow cameras sit in the same group: don't draw the ones out of the picture
    ;(tiles as unknown as { autoDisableRendererCulling: boolean }).autoDisableRendererCulling = false
    // The library's default cache (0.3-0.4 GB) is smaller than one view of
    // Google's city tiles, so anything off screen was evicted at once and had
    // to stream in again when the camera turned back. Keep ~2-3 GB resident.
    const lru = (tiles as unknown as { lruCache: { minSize: number; maxSize: number; minBytesSize: number; maxBytesSize: number } }).lruCache
    lru.minSize = 20000
    lru.maxSize = 30000
    lru.minBytesSize = 2.0 * 2 ** 30
    lru.maxBytesSize = 3.0 * 2 ** 30
    // A camera cropped to one piece of the frame (export in pieces) needs that
    // piece's pixel size here: its projection is already narrowed to the
    // piece, so detail per pixel then matches the full frame exactly.
    const fromRenderer = tiles.setResolutionFromRenderer
    tiles.setResolutionFromRenderer = (camera, renderer) => {
      const view = (camera as PerspectiveCamera).view
      if (view != null && view.enabled) return tiles.setResolution(camera, view.width, view.height)
      return fromRenderer.call(tiles, camera, renderer)
    }
    const onError = (e: unknown): void => {
      const msg = (e as { error?: Error }).error?.message ?? 'Tile load error'
      setUI({ status: `Tiles: ${msg}` })
    }
    const onLoad = (): void => setUI({ status: '' })
    tiles.addEventListener('load-error', onError)
    tiles.addEventListener('load-tileset', onLoad)
    runtime.tilesBusy = () => {
      const st = (tiles as unknown as { stats: { downloading: number; parsing: number; queued?: number } }).stats
      return st.downloading > 0 || st.parsing > 0 || (st.queued ?? 0) > 0
    }
    return () => {
      tiles.setResolutionFromRenderer = fromRenderer
      tiles.removeEventListener('load-error', onError)
      tiles.removeEventListener('load-tileset', onLoad)
      if (runtime.tiles === tiles) runtime.tiles = null
      runtime.tilesBusy = () => false
    }
  }, [tiles, setUI])

  // progress + attribution for the HUD
  useFrame(() => {
    if (tiles == null) return
    if (runtime.frameCounter % 15 === 0) {
      // tiles still to load, for the HUD's loading pill. One load runs from the
      // first pending tile until none are left; its bar is measured against
      // the most that were pending at once.
      const st = (tiles as unknown as { stats: { downloading: number; parsing: number; queued?: number } }).stats
      const pending = st.downloading + st.parsing + (st.queued ?? 0)
      const ui = useStore.getState().ui
      const peak = pending === 0 ? 0 : Math.max(ui.tilesPeak, pending)
      const step = Math.max(1, Math.round(peak * 0.02))
      if (pending !== ui.tilesPending && (pending === 0 || ui.tilesPending === 0 || Math.abs(pending - ui.tilesPending) >= step) || peak !== ui.tilesPeak) setUI({ tilesPending: pending, tilesPeak: peak })
      const attrs = (tiles as unknown as { getAttributions?: (t?: unknown[]) => { type: string; value: unknown }[] }).getAttributions?.() ?? []
      runtime.attribution = attrs.filter(a => a.type === 'string').map(a => String(a.value)).join(' · ')
    }
  })

  const gl = useThree(s => s.gl)
  const memoryArgs = useMemo(() => [{ renderer: gl }], [gl])
  const googleArgs = useMemo(() => [{ apiToken: source.googleKey, autoRefreshToken: true }], [source.googleKey])
  const ionArgs = useMemo(() => [{ apiToken: source.ionToken, assetId: source.ionAsset, autoRefreshToken: true }], [source.ionToken, source.ionAsset])
  const type = source.type !== 'splat' ? source.type : source.googleKey !== '' ? 'google' : source.ionToken !== '' ? 'ion' : null
  const key = `${type}:${source.googleKey}:${source.ionToken}:${source.ionAsset}:${source.url}`
  if (type == null) return null
  if (type === 'google' && source.googleKey === '') return null
  if (type === 'ion' && source.ionToken === '') return null
  if (type === 'url' && source.url === '') return null

  return (
    <TilesRenderer key={key} ref={setTiles} url={type === 'url' ? source.url : undefined}>
      {type === 'google' && (
        <TilesPlugin plugin={GoogleCloudAuthPlugin} args={googleArgs} />
      )}
      {type === 'ion' && (
        <TilesPlugin plugin={CesiumIonAuthPlugin} args={ionArgs} />
      )}
      <TilesPlugin plugin={GLTFExtensionsPlugin} dracoLoader={dracoLoader} />
      <TilesPlugin plugin={TileMemoryPlugin} args={memoryArgs} />
      <TilesPlugin plugin={TileCompressionPlugin} />
      <TilesPlugin plugin={UpdateOnChangePlugin} />
      <TilesPlugin plugin={TilesFadePlugin} />
      <TilesPlugin plugin={CreasedNormalsPlugin} args={CREASE_ARGS} />
    </TilesRenderer>
  )
}

// Gaussian splat scene placed at a geographic location in the ECEF world.
const Splat: FC = () => {
  const splat = useStore(s => s.project.source.splat)
  const gl = useThree(s => s.gl)
  const scene = useThree(s => s.scene)
  const spark = useMemo(() => new SparkRenderer({ renderer: gl }), [gl])

  useEffect(() => {
    scene.add(spark)
    return () => { scene.remove(spark) }
  }, [scene, spark])

  const captureId = splat?.captureId
  const url = splat?.url
  const [mesh, setMesh] = useState<SplatMesh | null>(null)
  const attempted = useRef<string | undefined>(undefined)
  const blend = useMemo(() => {
    const extent = dyno.dynoVec3(new Vector3(1, 1, 1))
    const center = dyno.dynoVec3(new Vector3())
    const gains = dyno.dynoVec3(new Vector3(1, 1, 1))
    const feather = dyno.dynoFloat()
    const types = { gsplat: dyno.Gsplat } as const
    const modifier = dyno.dynoBlock(types, types, ({ gsplat }) => new dyno.Dyno({
      inTypes: { gsplat: dyno.Gsplat, extent: 'vec3', center: 'vec3', gains: 'vec3', feather: 'float' },
      outTypes: types,
      inputs: { gsplat, extent, center, gains, feather },
      statements: ({ inputs: i, outputs: o }) => [
        `${o.gsplat} = ${i.gsplat};`,
        `${o.gsplat}.rgba.rgb *= ${i.gains};`,
        `vec3 margin = 1.0 - abs((${o.gsplat}.center - ${i.center}) / ${i.extent});`,
        `float edge = min(min(margin.x, margin.y), margin.z);`,
        `if (${i.feather} > 0.0) ${o.gsplat}.rgba.a *= smoothstep(0.0, ${i.feather}, edge);`,
      ],
    }).outputs)
    return { extent, center, gains, feather, modifier }
  }, [])

  useFrame(() => {
    if (captureId == null || attempted.current === captureId || runtime.frameCounter % 90 !== 0 || runtime.exportMode ||
        runtime.tiles == null || runtime.tilesBusy() || runtime.splat.state !== 'ready' || splat?.registration != null) return
    attempted.current = captureId
    alignScanWithMap(true)
  })

  useEffect(() => {
    if (!url && !captureId) return
    let active = true
    let m: SplatMesh | null = null
    runtime.splat = { box: null, count: 0, state: 'loading', error: '' }
    runtime.splatSamples = []
    getState().setUI({ status: 'Loading splat…' })
    const load = async (): Promise<void> => {
      if (captureId) {
        const { invoke } = await import('@tauri-apps/api/core')
        const bytes = await invoke<ArrayBuffer>('read_capture', { id: captureId })
        if (!active) return
        m = new SplatMesh({ fileBytes: new Uint8Array(bytes), fileName: 'scene.ply' })
      } else m = new SplatMesh({ url })
      setMesh(m)
      const sm = await m.initialized
      if (!active) return
      const box = sm.getBoundingBox(true)
      const data = sm.packedSplats
      if (data != null) {
        const points: Vector3[] = []
        const colors: [number, number, number][] = []
        const count = Math.min(400, data.numSplats)
        for (let i = 0; i < count; i++) {
          const sample = data.getSplat(Math.floor(i * data.numSplats / count))
          if (sample.opacity > 0.35 && box.containsPoint(sample.center)) {
            points.push(sample.center.clone())
            colors.push([sample.color.r, sample.color.g, sample.color.b])
          }
        }
        runtime.splatSamples = points
        runtime.splatColors = colors
      }
      runtime.splat = { box, count: sm.packedSplats?.numSplats ?? 0, state: 'ready', error: '' }
      getState().setUI({ status: `Splat loaded · ${(runtime.splat.count / 1e6).toFixed(2)} M splats` })
    }
    void load().catch((e: unknown) => {
      if (!active) return
      runtime.splat = { box: null, count: 0, state: 'error', error: String((e as Error)?.message ?? e) }
      getState().setUI({ status: `Splat failed to load: ${runtime.splat.error}` })
    })
    return () => { active = false; runtime.splatSamples = []; runtime.splatColors = []; m?.dispose(); setMesh(null) }
  }, [url, captureId])

  useEffect(() => {
    if (mesh == null || splat == null) return
    mesh.layers.enable(LIGHTING_MASK_LAYER)
    const pos = geoToECEF(splat.lon, splat.lat, splat.alt)
    // Splat local frame: Y up (or flipped, common for COLMAP output), -Z north
    mesh.position.copy(pos)
    mesh.quaternion.copy(scanRotation(splat, pos))
    mesh.scale.setScalar(splat.scale)
    mesh.opacity = splat.opacity ?? 1
    mesh.updateMatrixWorld(true)
    scene.add(mesh)
    return () => {
      scene.remove(mesh)
    }
  }, [mesh, splat, scene])

  useEffect(() => {
    if (mesh == null || splat == null) return
    let active = true
    void mesh.initialized.then(valid => {
      if (!active) return
      const box = valid.getBoundingBox(true)
      box.getSize(blend.extent.value).multiplyScalar(0.5).max(new Vector3(0.001, 0.001, 0.001))
      box.getCenter(blend.center.value)
      blend.feather.value = splat.feather ?? 0
      blend.gains.value.fromArray(splat.colorGain ?? [1, 1, 1])
      mesh.objectModifier = blend.modifier
      mesh.updateGenerator()
    }).catch(() => {})
    return () => { active = false }
  }, [mesh, splat?.feather, splat?.colorGain, blend])
  return null
}

export const World: FC = () => {
  const type = useStore(s => s.project.source.type)
  const showTiles = useStore(s => s.project.source.showTilesWithSplat)
  const hasSplat = useStore(s => s.project.source.splat != null)
  return (
    <>
      {(type !== 'splat' || showTiles) && <Tiles />}
      {hasSplat && <Splat />}
    </>
  )
}
