import { Matrix4, Quaternion, Vector3 } from 'three'
import { directionFromHP, ecefToGeo, geoToECEF, orientation } from './geo'
import type { SplatPlacement } from '../state/store'

const rad = Math.PI / 180
const xAxis = new Vector3(1, 0, 0), zAxis = new Vector3(0, 0, 1)

export function scanRotation(splat: SplatPlacement, position: Vector3): Quaternion {
  const rotation = orientation(position, directionFromHP(position, splat.heading, 0), 0)
  if (splat.registration) rotation.multiply(new Quaternion().fromArray(splat.registration))
  rotation.multiply(new Quaternion().setFromAxisAngle(xAxis, (splat.tilt ?? 0) * rad))
  rotation.multiply(new Quaternion().setFromAxisAngle(zAxis, (splat.roll ?? 0) * rad))
  if (splat.flipY) rotation.multiply(new Quaternion().setFromAxisAngle(xAxis, Math.PI))
  return rotation
}

type Hit = { point: Vector3; normal: Vector3 }
type Probe = (point: Vector3, radius: number) => Hit | undefined
type Match = { source: Vector3; hit: Hit; distance: number }
type Score = { matches: Match[]; rms: number }

function solve(rows: number[][]): number[] | null {
  for (let column = 0; column < 7; column++) {
    let pivot = column
    for (let row = column + 1; row < 7; row++) if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row
    if (Math.abs(rows[pivot][column]) < 0.04) return null
    ;[rows[column], rows[pivot]] = [rows[pivot], rows[column]]
    const divisor = rows[column][column]
    for (let j = column; j <= 7; j++) rows[column][j] /= divisor
    for (let row = 0; row < 7; row++) {
      if (row === column) continue
      const factor = rows[row][column]
      for (let j = column; j <= 7; j++) rows[row][j] -= factor * rows[column][j]
    }
  }
  return rows.map(row => row[7])
}

function score(points: Vector3[], transform: Matrix4, probe: Probe, radius: number): Score {
  const matches: Match[] = []
  for (const point of points) {
    const source = point.clone().applyMatrix4(transform)
    const hit = probe(source, radius)
    if (hit != null) matches.push({ source, hit, distance: source.distanceTo(hit.point) })
  }
  const sum = matches.reduce((s, match) => s + match.distance ** 2, 0) + (points.length - matches.length) * radius ** 2
  return { matches, rms: Math.sqrt(sum / points.length) }
}

/** Local point-to-plane registration, around an existing approximate placement. */
export function fitScan(splat: SplatPlacement, samples: Vector3[], probe: Probe): { placement: SplatPlacement; rms: number; coverage: number } | null {
  if (samples.length < 160) return null
  const origin = geoToECEF(splat.lon, splat.lat, splat.alt)
  const rotation = scanRotation(splat, origin)
  const scale = new Vector3().setScalar(splat.scale)
  const transform = new Matrix4().compose(origin, rotation, scale)
  const training = samples.filter((_, i) => i % 4 !== 0)
  const validation = samples.filter((_, i) => i % 4 === 0)
  const radius = 4
  const initial = score(validation, transform, probe, radius)
  const stepRotation = new Quaternion()
  for (let iteration = 0; iteration < 6; iteration++) {
    const matches = score(training, transform, probe, radius).matches
    if (matches.length < training.length * 0.65) return null
    const center = matches.reduce((p, m) => p.add(m.source), new Vector3()).divideScalar(matches.length)
    const spread = Math.sqrt(matches.reduce((s, m) => s + m.source.distanceToSquared(center), 0) / matches.length)
    if (spread < 3) return null
    const equations = Array.from({ length: 7 }, () => Array<number>(8).fill(0))
    for (const { source, hit, distance } of matches) {
      const normal = hit.normal
      const relative = source.clone().sub(center).divideScalar(spread)
      const turn = relative.clone().cross(normal)
      const row = [normal.x, normal.y, normal.z, turn.x, turn.y, turn.z, relative.dot(normal)]
      const residual = hit.point.clone().sub(source).dot(normal)
      const weight = 1 / Math.max(1, distance)
      for (let i = 0; i < 7; i++) {
        for (let j = 0; j < 7; j++) equations[i][j] += row[i] * row[j] * weight
        equations[i][7] += row[i] * residual * weight
      }
    }
    const delta = solve(equations)
    if (delta == null) return null
    const move = new Vector3(...delta.slice(0, 3) as [number, number, number])
    const turn = new Vector3(delta[3], delta[4], delta[5]).divideScalar(spread)
    const stretch = 1 + delta[6] / spread
    if (move.length() > 3 || turn.length() > 0.13 || stretch < 0.9 || stretch > 1.1) return null
    const angle = turn.length()
    if (angle > 1e-8) stepRotation.setFromAxisAngle(turn.divideScalar(angle), angle)
    else stepRotation.identity()
    const nextScale = new Vector3().setFromMatrixScale(transform).multiplyScalar(stretch)
    const position = new Vector3().setFromMatrixPosition(transform).sub(center).multiplyScalar(stretch).applyQuaternion(stepRotation).add(center).add(move)
    const nextRotation = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(transform)).premultiply(stepRotation)
    transform.compose(position, nextRotation, nextScale)
  }
  const final = score(validation, transform, probe, radius)
  const coverage = final.matches.length / validation.length
  const position = new Vector3().setFromMatrixPosition(transform)
  const fittedRotation = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(transform))
  const fittedScale = new Vector3().setFromMatrixScale(transform).x
  if (coverage < 0.9 || final.rms > 1.5 || final.rms > initial.rms * 0.88 ||
      position.distanceTo(origin) > 8 || fittedRotation.angleTo(rotation) > 0.25 ||
      fittedScale / splat.scale < 0.78 || fittedScale / splat.scale > 1.28) return null

  const geo = ecefToGeo(position)
  const base = scanRotation({ ...splat, registration: undefined, tilt: 0, roll: 0, flipY: false }, position)
  const manual = scanRotation({ ...splat, registration: undefined, heading: 0 }, position)
  const manualBase = scanRotation({ ...splat, registration: undefined, heading: 0, tilt: 0, roll: 0, flipY: false }, position)
  const correction = base.invert().multiply(fittedRotation).multiply(manualBase.invert().multiply(manual).invert())
  return { placement: { ...splat, ...geo, scale: fittedScale, registration: correction.toArray() }, rms: final.rms, coverage }
}
