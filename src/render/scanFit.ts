import { Color, Matrix3, Mesh, Raycaster, Vector3, type Intersection, type MeshBasicMaterial } from 'three'
import { enu, geoToECEF } from '../lib/geo'
import { fitScan, scanRotation } from '../lib/scanRegistration'
import { runtime } from '../state/runtime'
import { getState, useStore } from '../state/store'
import { currentProduction } from '../state/production'

export function alignScanWithMap(quiet = false): boolean {
  const state = getState()
  const splat = state.project.source.splat
  const tiles = runtime.tiles
  const samples = runtime.splatSamples
  if (splat == null || tiles == null || samples.length === 0 || runtime.splat.state !== 'ready') {
    if (!quiet) state.setUI({ status: 'Load the scan and stream the surrounding map before aligning' })
    return false
  }
  const { east, north, up } = enu(geoToECEF(splat.lon, splat.lat, splat.alt))
  const ray = new Raycaster()
  ray.firstHitOnly = true
  const transformNormal = new Matrix3()
  const fit = fitScan(splat, samples, (point, radius) => {
    ray.far = radius * 2
    let best = radius ** 2
    let match: { point: Vector3; normal: Vector3 } | undefined
    for (const axis of [east, north, up]) {
      for (const side of [1, -1]) {
        ray.ray.origin.copy(point).addScaledVector(axis, radius * side)
        ray.ray.direction.copy(axis).multiplyScalar(-side)
        const hit = ray.intersectObject(tiles.group, true)[0]
        if (hit?.face == null || hit.point.distanceToSquared(point) >= best) continue
        best = hit.point.distanceToSquared(point)
        const normal = hit.face.normal.clone().applyNormalMatrix(transformNormal.getNormalMatrix(hit.object.matrixWorld))
        match = { point: hit.point.clone(), normal }
      }
    }
    return match
  })
  if (fit == null) {
    if (!quiet) state.setUI({ status: 'No confident match. Move, rotate, or scale the scan closer to the map and retry.' })
    return false
  }
  const production = currentProduction()
  state.set(p => ({ source: { ...p.source, splat: fit.placement } }))
  if (splat.captureId && production.captures?.some(c => c.captureId === splat.captureId)) {
    useStore.setState({ production: { ...currentProduction(), captures: production.captures.map(c => c.captureId === splat.captureId ? fit.placement : c) } })
  }
  state.setUI({ status: `Scan aligned · ${fit.rms.toFixed(2)} m error · ${Math.round(fit.coverage * 100)}% coverage` })
  return true
}

export function matchScanColors(): void {
  const state = getState()
  const splat = state.project.source.splat
  const tiles = runtime.tiles
  const report = (status: string): void => state.setUI({ status })
  if (splat == null || tiles == null || runtime.splatSamples.length === 0) {
    report('Load the scan and its map tiles to match colors')
    return
  }
  const origin = geoToECEF(splat.lon, splat.lat, splat.alt)
  const rotation = scanRotation(splat, origin)
  const axes = enu(origin)
  const ratios = [[], [], []] as [number[], number[], number[]]
  const ray = new Raycaster()
  ray.firstHitOnly = true
  ray.far = 1.5
  const surface = new Color()
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (context == null) return
  const unreadable = new Set<unknown>()
  function colorAt(hit: Intersection): Color | null {
    if (!(hit.object instanceof Mesh) || hit.uv == null) return null
    const mat = (Array.isArray(hit.object.material) ? hit.object.material[hit.face?.materialIndex ?? 0] : hit.object.material) as MeshBasicMaterial
    const texture = mat?.map
    const image = texture?.image as (CanvasImageSource & { width: number; height: number }) | undefined
    if (texture == null || image == null || !image.width || !image.height || unreadable.has(image)) return null
    const uv = hit.uv.clone()
    texture.transformUv(uv)
    try {
      const x = Math.min(image.width - 1, Math.max(0, Math.floor(uv.x * image.width)))
      const y = Math.min(image.height - 1, Math.max(0, Math.floor(uv.y * image.height)))
      context!.clearRect(0, 0, 1, 1)
      context!.drawImage(image, x, y, 1, 1, 0, 0, 1, 1)
      const p = context!.getImageData(0, 0, 1, 1).data
      return p[3] < 200 ? null : surface.setRGB(p[0] / 255, p[1] / 255, p[2] / 255).convertSRGBToLinear()
    } catch { unreadable.add(image); canvas.width = 1; return null }
  }
  for (let i = 0; i < runtime.splatSamples.length; i += 3) {
    const point = runtime.splatSamples[i].clone().multiplyScalar(splat.scale).applyQuaternion(rotation).add(origin)
    let closest: Intersection | undefined
    for (const axis of [axes.east, axes.north, axes.up]) {
      for (const side of [1, -1]) {
        ray.ray.origin.copy(point).addScaledVector(axis, side * 0.75)
        ray.ray.direction.copy(axis).multiplyScalar(-side)
        const hit = ray.intersectObject(tiles.group, true)[0]
        if (hit && Math.abs(hit.distance - 0.75) < Math.abs((closest?.distance ?? 0) - 0.75)) closest = hit
      }
    }
    const color = closest && colorAt(closest)
    if (color == null) continue
    const target = color.toArray()
    runtime.splatColors[i]?.forEach((value, channel) => {
      if (value > 0.08 && value < 0.9 && target[channel] > 0.05 && target[channel] < 0.95) ratios[channel].push(target[channel] / value)
    })
  }
  if (ratios.some(values => values.length < 18)) {
    report('Too few readable matching map pixels. Adjust the RGB gains to match by eye.')
    return
  }
  const colorGain = ratios.map(values => {
    values.sort((a, b) => a - b)
    return Math.min(1.65, Math.max(0.65, values[Math.floor(values.length / 2)]))
  }) as [number, number, number]
  state.set(p => ({ source: { ...p.source, splat: { ...splat, colorGain } } }))
  report('Matched scan color against the surrounding map')
}
