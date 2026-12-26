import { Ellipsoid, Geodetic, radians, degrees } from '@takram/three-geospatial'
import { Matrix4, Quaternion, Vector3, type Camera } from 'three'

const DEG = Math.PI / 180
const ell = Ellipsoid.WGS84

export interface Pose {
  lon: number; lat: number; alt: number // degrees, degrees, metres (ellipsoidal)
  heading: number; pitch: number; roll: number // degrees
}

const _e = new Vector3(), _n = new Vector3(), _u = new Vector3()
const _f = new Vector3(), _r = new Vector3(), _up = new Vector3()
const _m = new Matrix4()
const _geo = new Geodetic()

export function geoToECEF(lon: number, lat: number, alt: number, out = new Vector3()): Vector3 {
  return new Geodetic(radians(lon), radians(lat), alt).toECEF(out)
}

export function ecefToGeo(p: Vector3): { lon: number; lat: number; alt: number } {
  try {
    _geo.setFromECEF(p)
  } catch {
    return { lon: 0, lat: 0, alt: 0 }
  }
  return { lon: degrees(_geo.longitude), lat: degrees(_geo.latitude), alt: _geo.height }
}

export function enu(p: Vector3): { east: Vector3; north: Vector3; up: Vector3 } {
  ell.getEastNorthUpVectors(p, _e, _n, _u)
  return { east: _e.clone(), north: _n.clone(), up: _u.clone() }
}

/** Forward vector in ECEF from heading (cw from north) and pitch (up +). */
export function directionFromHP(p: Vector3, heading: number, pitch: number, out = new Vector3()): Vector3 {
  ell.getEastNorthUpVectors(p, _e, _n, _u)
  const h = heading * DEG, t = pitch * DEG
  return out
    .copy(_n).multiplyScalar(Math.cos(h) * Math.cos(t))
    .addScaledVector(_e, Math.sin(h) * Math.cos(t))
    .addScaledVector(_u, Math.sin(t))
    .normalize()
}

/** Orientation quaternion for a camera at p looking along forward with roll. */
export function orientation(p: Vector3, forward: Vector3, roll: number, out = new Quaternion()): Quaternion {
  ell.getEastNorthUpVectors(p, _e, _n, _u)
  _f.copy(forward).normalize()
  _r.crossVectors(_f, _u)
  if (_r.lengthSq() < 1e-10) _r.copy(_e) // looking straight down/up
  _r.normalize()
  _up.crossVectors(_r, _f).normalize()
  if (roll !== 0) {
    const q = new Quaternion().setFromAxisAngle(_f, -roll * DEG)
    _r.applyQuaternion(q)
    _up.applyQuaternion(q)
  }
  _m.makeBasis(_r, _up, _f.clone().negate())
  return out.setFromRotationMatrix(_m)
}

export function applyPose(cam: Camera, pose: Pose): void {
  geoToECEF(pose.lon, pose.lat, pose.alt, cam.position)
  const f = directionFromHP(cam.position, pose.heading, pose.pitch)
  orientation(cam.position, f, pose.roll, cam.quaternion)
  ell.getSurfaceNormal(cam.position, cam.up)
  cam.updateMatrixWorld(true)
}

export function applyLookAt(cam: Camera, lon: number, lat: number, alt: number, target: Vector3, roll: number): void {
  geoToECEF(lon, lat, alt, cam.position)
  const f = target.clone().sub(cam.position)
  if (f.lengthSq() < 1e-6) f.copy(directionFromHP(cam.position, 0, -45))
  orientation(cam.position, f, roll, cam.quaternion)
  ell.getSurfaceNormal(cam.position, cam.up)
  cam.updateMatrixWorld(true)
}

export function readPose(cam: Camera): Pose {
  const g = ecefToGeo(cam.position)
  ell.getEastNorthUpVectors(cam.position, _e, _n, _u)
  const f = new Vector3(0, 0, -1).applyQuaternion(cam.quaternion)
  const x = new Vector3(1, 0, 0).applyQuaternion(cam.quaternion)
  const pitch = Math.asin(Math.max(-1, Math.min(1, f.dot(_u)))) / DEG
  let heading = Math.atan2(f.dot(_e), f.dot(_n)) / DEG
  if (Math.abs(pitch) > 89.5) {
    // degenerate: derive heading from the camera's up vector instead
    const y = new Vector3(0, 1, 0).applyQuaternion(cam.quaternion)
    heading = Math.atan2(y.dot(_e), y.dot(_n)) / DEG
  }
  const r0 = new Vector3().crossVectors(f, _u)
  let roll = 0
  if (r0.lengthSq() > 1e-10) {
    r0.normalize()
    roll = -Math.atan2(new Vector3().crossVectors(r0, x).dot(f), r0.dot(x)) / DEG
  }
  return { lon: g.lon, lat: g.lat, alt: g.alt, heading, pitch, roll }
}

/** An angle as the shortest way round: -180 to 180 degrees, however often it has gone round. */
export const wrap180 = (a: number): number => a - 360 * Math.round(a / 360)

/** Offset a geodetic point by metres east/north. */
export function offsetGeo(lon: number, lat: number, east: number, north: number): { lon: number; lat: number } {
  const R = 6378137
  return {
    lat: lat + (north / R) / DEG,
    lon: lon + (east / (R * Math.cos(lat * DEG))) / DEG,
  }
}

export function distanceMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const R = 6371008.8
  const dLat = (lat2 - lat1) * DEG, dLon = (lon2 - lon1) * DEG
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

export function bearing(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const y = Math.sin((lon2 - lon1) * DEG) * Math.cos(lat2 * DEG)
  const x = Math.cos(lat1 * DEG) * Math.sin(lat2 * DEG) - Math.sin(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.cos((lon2 - lon1) * DEG)
  return Math.atan2(y, x) / DEG
}

/** Approximate local solar time -> UTC Date for a given day-of-year. */
export function solarDate(year: number, dayOfYear: number, localHours: number, lon: number): Date {
  const utcHours = localHours - lon / 15
  return new Date(Date.UTC(year, 0, 1) + (dayOfYear - 1) * 86400000 + utcHours * 3600000)
}
