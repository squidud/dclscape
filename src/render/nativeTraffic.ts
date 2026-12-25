// Hands the app's traffic to the native renderer (native/engine/src/traffic.rs).
//
// The traffic simulation needs the app (the OpenStreetMap network, height hits on
// the streamed tiles, the placed life), so the app records what it would draw at a
// time and the engine draws exactly that:
//  - meshes tagged userData.native ('albedo': birds / aircraft, lit by the
//    atmosphere like the terrain; 'lit': vehicles with their physical materials;
//    'lamp': vehicle lamp lenses; 'decal': contact / sun shadows under vehicles),
//    with world matrices in float64;
//  - 'beam': what headlamps and tail lamps throw on the road (HeadlightPass.ts);
//  - the aircraft and vehicle point lights and the contrails of SkyTrafficPass,
//    in world space;
//  - the vehicles' light sources (sun light, sky light probe, the PMREM
//    reflection map).
//
// Format of one record (a "TRF1" blob): u32 json length, json, zero padding to
// 8 bytes, then the binary arrays the json points at (byte offsets from the start
// of the binary part). Geometry goes once into a separate library blob with the
// same layout.

import {
  BufferGeometry, Camera, Color, DataTexture, EquirectangularReflectionMapping, FloatType, InstancedMesh, LightProbe, Matrix4, Mesh, MeshStandardMaterial, Object3D, OrthographicCamera,
  PMREMGenerator, PerspectiveCamera, PlaneGeometry, RGBAFormat, Scene, ShaderMaterial, Uniform, Vector3, WebGLRenderTarget, type Texture, type WebGLRenderer,
} from 'three'
import { skyTraffic } from './SkyTrafficPass'
import { ENV_H, ENV_W, buildEnv, vehicleLight } from './GroundTraffic'
import { beamBox, headlights } from './HeadlightPass'
import { runtime } from '../state/runtime'

type Kind = 'albedo' | 'lit' | 'lamp' | 'decal'

class Blob {
  parts: ArrayBufferView[] = []
  size = 0
  add(a: Float64Array | Float32Array | Uint32Array): { off: number; n: number } {
    const off = this.size
    this.parts.push(a)
    this.size += a.byteLength
    const pad = (8 - (this.size % 8)) % 8
    if (pad > 0) { this.parts.push(new Uint8Array(pad)); this.size += pad }
    return { off, n: a.length }
  }
  finish(json: unknown): Uint8Array {
    const head = new TextEncoder().encode(JSON.stringify(json))
    const hpad = (8 - ((4 + head.length) % 8)) % 8
    const out = new Uint8Array(4 + head.length + hpad + this.size)
    new DataView(out.buffer).setUint32(0, head.length, true)
    out.set(head, 4)
    let o = 4 + head.length + hpad
    for (const p of this.parts) { out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), o); o += p.byteLength }
    return out
  }
}

// --- geometry library ---------------------------------------------------------------
const geoIds = new Map<string, number>()
let pendingGeos: BufferGeometry[] = []

function geoId(g: BufferGeometry): number {
  let id = geoIds.get(g.uuid)
  if (id == null) { id = geoIds.size; geoIds.set(g.uuid, id); pendingGeos.push(g) }
  return id
}

/**
 * A new engine export: the engine dropped the last one's uploads (POST
 * /clear), so every geometry goes again. Without this, every engine render
 * after the first of a session had no traffic: the vehicles' models had gone
 * with the first render's uploads (2026-12-18).
 */
export function resetTrafficLibrary(): void {
  geoIds.clear()
  pendingGeos = []
}

/** Geometry first seen since the last call (or reset), as a library blob (null if none). Ids are stable for one export. */
export function takeTrafficLibrary(): Uint8Array | null {
  if (pendingGeos.length === 0) return null
  const b = new Blob()
  const geos = pendingGeos.map(g => {
    const pos = g.attributes.position, nor = g.attributes.normal, col = g.attributes.color
    const f = (a: typeof pos | undefined, k: number): Float32Array | null => {
      if (a == null) return null
      const o = new Float32Array(a.count * k)
      for (let i = 0; i < a.count; i++) for (let c = 0; c < k; c++) o[i * k + c] = c === 0 ? a.getX(i) : c === 1 ? a.getY(i) : c === 2 ? a.getZ(i) : a.getW(i)
      return o
    }
    const index = g.index != null ? b.add(new Uint32Array(Array.from(g.index.array as ArrayLike<number>))) : null
    const colors = col != null ? f(col, 3) : null
    return {
      id: geoIds.get(g.uuid), vertices: pos.count,
      position: b.add(f(pos, 3)!), normal: nor != null ? b.add(f(nor, 3)!) : null, color: colors != null ? b.add(colors) : null,
      index, groups: g.groups.map(gr => ({ start: gr.start, count: gr.count, material: gr.materialIndex ?? 0 })),
    }
  })
  pendingGeos = []
  return b.finish({ geometries: geos })
}

// --- one time sample -------------------------------------------------------------------
const _m = new Matrix4(), _w = new Matrix4(), _v = new Vector3(), _c = new Color()

function visible(o: Object3D): boolean {
  for (let p: Object3D | null = o; p != null; p = p.parent) if (!p.visible) return false
  return true
}

function materialParams(m: MeshStandardMaterial): Record<string, unknown> {
  const p = m as MeshStandardMaterial & { clearcoat?: number; clearcoatRoughness?: number; ior?: number; specularIntensity?: number; specularColor?: Color; isMeshPhysicalMaterial?: boolean }
  const patch = (m.userData.nativePatch ?? { instanceColor: true, sunVis: false }) as { instanceColor: boolean; sunVis: boolean }
  return {
    color: m.color.toArray(), vertexColors: m.vertexColors, instanceColor: patch.instanceColor, sunVis: patch.sunVis,
    roughness: m.roughness, metalness: m.metalness, physical: p.isMeshPhysicalMaterial === true,
    clearcoat: p.clearcoat ?? 0, clearcoatRoughness: p.clearcoatRoughness ?? 0, ior: p.ior ?? 1.5,
    specularIntensity: p.specularIntensity ?? 1, specularColor: p.specularColor?.toArray() ?? [1, 1, 1],
    emissive: m.emissive.clone().multiplyScalar(m.emissiveIntensity).toArray(), envMapIntensity: m.envMapIntensity,
  }
}

/**
 * What the traffic would draw right now (call after a frame's useFrame updates and
 * before the scene changes again). `camera` is the camera of that frame, to put the
 * view-space lights and contrails into the world.
 */
export function captureTraffic(scene: Scene, camera: PerspectiveCamera): Uint8Array {
  const b = new Blob()
  const draws: unknown[] = []
  scene.traverse(o => {
    const kind = o.userData.native as Kind | undefined
    if (kind == null || !(o instanceof Mesh) || !visible(o)) return
    const inst = o instanceof InstancedMesh ? o : null
    const n = inst != null ? inst.count : 1
    if (n <= 0) return
    o.updateWorldMatrix(true, false)
    const mats = new Float64Array(n * 12)
    const cols = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      if (inst != null) { inst.getMatrixAt(i, _m); _w.multiplyMatrices(o.matrixWorld, _m) } else _w.copy(o.matrixWorld)
      const e = _w.elements // column-major; store the top 3 rows, row-major
      mats.set([e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]], i * 12)
      if (inst?.instanceColor != null) { inst.getColorAt(i, _c); cols.set([_c.r, _c.g, _c.b], i * 3) } else cols.set([1, 1, 1], i * 3)
    }
    const geo = o.geometry as BufferGeometry
    const sunAttr = geo.attributes.sunVis
    const sun = new Float32Array(n).fill(1), sky = new Float32Array(n).fill(1)
    if (sunAttr != null) for (let i = 0; i < n; i++) { sun[i] = sunAttr.getX(i); sky[i] = sunAttr.getY(i) }
    const matList = (Array.isArray(o.material) ? o.material : [o.material]) as MeshStandardMaterial[]
    draws.push({
      kind, geometry: geoId(geo), instances: n, matrices: b.add(mats), colors: b.add(cols), sunVis: b.add(sun), ...(sunAttr != null ? { skyVis: b.add(sky) } : {}),
      materials: kind === 'lit' ? matList.map(materialParams) : [],
      vertexColors: (matList[0] as { vertexColors?: boolean }).vertexColors === true,
    })
  })

  const nB = headlights.n
  if (nB > 0) {
    const mats = new Float64Array(nB * 12), cols = new Float32Array(nB * 3)
    for (let i = 0; i < nB; i++) {
      const e = _w.multiplyMatrices(headlights.toWorld, _m.fromArray(headlights.matrix, i * 16)).elements
      mats.set([e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]], i * 12)
      cols.set([headlights.light[i * 4], headlights.light[i * 4 + 1], 0], i * 3)
    }
    draws.push({
      kind: 'beam', geometry: geoId(beamBox), instances: nB, matrices: b.add(mats), colors: b.add(cols), lamp: b.add(headlights.lamp.slice(0, nB * 4)),
      materials: [], vertexColors: false, beta: headlights.beta, cdUnits: headlights.cdUnits,
    })
  }

  // point lights and contrails (view space in skyTraffic) -> world
  const cw = camera.matrixWorld
  const H = runtime.composer?.inputBuffer?.height ?? 1080
  const omegaPx = Math.pow((2 * Math.tan((camera.fov * Math.PI) / 360)) / H, 2)
  const nL = skyTraffic.nLights
  const lp = new Float64Array(nL * 3), le = new Float32Array(nL * 3)
  for (let i = 0; i < nL; i++) {
    _v.fromArray(skyTraffic.lightPos, i * 3).applyMatrix4(cw)
    lp.set([_v.x, _v.y, _v.z], i * 3)
    // radiance per pixel -> illuminance at the lens (renderer units): the engine divides by its own pixel solid angle
    for (let k = 0; k < 3; k++) le[i * 3 + k] = skyTraffic.lightRad[i * 3 + k] * omegaPx
  }
  const nT = skyTraffic.nTrail
  const tp = new Float64Array(nT * 3), ta = new Float32Array(nT * 2)
  for (let i = 0; i < nT; i++) {
    _v.fromArray(skyTraffic.trailPos, i * 3).applyMatrix4(cw)
    tp.set([_v.x, _v.y, _v.z], i * 3)
    ta[i * 2] = skyTraffic.trailAttr[i * 2]; ta[i * 2 + 1] = skyTraffic.trailAttr[i * 2 + 1]
  }

  // the vehicles' light sources
  let light: unknown = null
  const { sun, sky } = vehicleLight
  if (sun != null && sky != null) {
    sun.updateMatrixWorld(); sun.target.updateMatrixWorld()
    const d = new Vector3().setFromMatrixPosition(sun.matrixWorld).sub(new Vector3().setFromMatrixPosition(sun.target.matrixWorld)).normalize()
    light = {
      sunDir: d.toArray(), sunColor: sun.color.clone().multiplyScalar(sun.intensity).toArray(),
      sh: sky.sh.coefficients.flatMap(c => c.clone().multiplyScalar(sky.intensity).toArray()),
    }
  }
  return b.finish({
    draws, lights: { count: nL, position: b.add(lp), illuminance: b.add(le) },
    trails: { count: nT, position: b.add(tp), attr: b.add(ta), contrailVis: skyTraffic.contrailVis },
    vehicleLight: light,
  })
}

// --- the PMREM reflection map ---------------------------------------------------------------
/**
 * What the vehicles mirror, in nine parts: the map of each light probe coefficient alone, every mip level of the PMREM
 * cube, sampled at its own texel centres (faces in the GL order +x -x +y -y +z -z, rows from t = 0). The map is a plain
 * sum over the coefficients (GroundTraffic.tsx buildEnv) and red, green and blue are alike, so with the coefficients
 * every time sample records, the engine makes each frame's own map. One finished map for the whole shot was the last
 * frame's: in a timelapse into the day all vehicles of the night shone white (2026-12-24). Null without vehicles.
 */
export function captureVehicleEnv(renderer: WebGLRenderer): Uint8Array | null {
  if (vehicleLight.env == null || vehicleLight.sky == null) return null
  const pmrem = new PMREMGenerator(renderer)
  const probe = new LightProbe()
  const sky = new Float32Array(ENV_W * ENV_H * 4)
  const tex = new DataTexture(sky, ENV_W, ENV_H, RGBAFormat, FloatType)
  tex.mapping = EquirectangularReflectionMapping
  const mat = new ShaderMaterial({
    uniforms: { envMap: new Uniform<Texture | null>(null), face: new Uniform(0), lod: new Uniform(0), size: new Uniform(1) },
    vertexShader: 'void main() { gl_Position = vec4(position.xy * 2.0, 0.0, 1.0); }',
    fragmentShader: `
      uniform samplerCube envMap; uniform int face; uniform float lod; uniform float size;
      void main() {
        vec2 st = gl_FragCoord.xy / size * 2.0 - 1.0; // s, t in -1..1 (row 0 = t -1)
        float s = st.x, t = st.y;
        vec3 d = face == 0 ? vec3(1.0, -t, -s) : face == 1 ? vec3(-1.0, -t, s) : face == 2 ? vec3(s, 1.0, t)
          : face == 3 ? vec3(s, -1.0, -t) : face == 4 ? vec3(s, -t, 1.0) : vec3(-s, -t, -1.0);
        gl_FragColor = vec4(textureLod(envMap, d, lod).rgb, 1.0);
      }`,
  })
  const quad = new Mesh(new PlaneGeometry(1, 1), mat)
  const sc = new Scene(); sc.add(quad)
  const cam = new OrthographicCamera()
  const b = new Blob()
  const prev = renderer.getRenderTarget()
  const parts: { off: number; n: number }[][] = []
  let size = 1
  for (let k = 0; k < 9; k++) {
    probe.sh.coefficients.forEach((c, i) => c.setScalar(i === k ? 1 : 0))
    buildEnv(probe, new Color(), vehicleLight.up, sky)
    tex.needsUpdate = true
    const rt = pmrem.fromEquirectangular(tex)
    size = rt.width
    // only the prefiltered levels exist (PMREMGenerator: log2(size) - LOD_MIN + 1); ENVMAP_MAX_LOD = levels - 1
    const levels = Math.max(1, rt.texture.mipmaps.length)
    mat.uniforms.envMap.value = rt.texture
    const out: { off: number; n: number }[] = []
    for (let l = 0; l < levels; l++) {
      const s = Math.max(1, size >> l)
      const t = new WebGLRenderTarget(s, s, { type: FloatType, format: RGBAFormat, depthBuffer: false })
      const data = new Float32Array(s * s * 4), red = new Float32Array(6 * s * s)
      for (let f = 0; f < 6; f++) {
        mat.uniforms.face.value = f; mat.uniforms.lod.value = l; mat.uniforms.size.value = s
        renderer.setRenderTarget(t)
        renderer.render(sc, cam as Camera)
        renderer.readRenderTargetPixels(t, 0, 0, s, s, data)
        for (let i = 0; i < s * s; i++) red[f * s * s + i] = data[i * 4]
      }
      t.dispose()
      out.push(b.add(red))
    }
    rt.dispose()
    parts.push(out)
  }
  renderer.setRenderTarget(prev)
  mat.dispose(); quad.geometry.dispose(); tex.dispose(); pmrem.dispose()
  return b.finish({ size, parts })
}
