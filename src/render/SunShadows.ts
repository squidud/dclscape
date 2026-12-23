// Cast sun shadows for the 3D tiles.
//
// Google's photorealistic tiles carry the shadows of the moment they were
// photographed (usually near midday), and the aerial perspective relights them
// for our sun only through each face's normal. Nothing cast a shadow, so at
// golden hour a city had warm, low light but no long shadows. Here the tiles
// are drawn from the sun into two distance maps (a sharp one near the camera,
// a wide one further out), and the patched aerial perspective (see
// atmospherePatch.ts) multiplies direct sunlight by the visibility it reads
// back. Sky light is untouched, so shadows stay lit by the blue sky.
//
// Everything the shader needs is relative to the camera: the city sits 6,400 km
// from the ECEF origin, where float32 would lose the metre.

import {
  Color, DoubleSide, FloatType, Matrix4, Mesh, NearestFilter, Object3D, OrthographicCamera, RedFormat, Scene, ShaderMaterial, Sphere, Uniform, Vector2,
  Vector3, Vector4, WebGLRenderTarget, type Camera, type WebGLRenderer,
} from 'three'

const SIZE = 2048
const FAR_SCALE = 5
/** texels a map moves at a time: 1/16 of its width */
const STEP = 128

const depthMaterial = new ShaderMaterial({
  // distance from the sun camera along the sun direction (view-space -z)
  vertexShader: /* glsl */ `
    #include <common>
    #include <batching_pars_vertex>
    varying float vDist;
    void main() {
      #include <batching_vertex>
      #include <begin_vertex>
      #include <project_vertex>
      vDist = -mvPosition.z;
    }`,
  fragmentShader: /* glsl */ `
    varying float vDist;
    void main() { gl_FragColor = vec4(vDist, 0.0, 0.0, 1.0); }`,
  side: DoubleSide,
})

// Both maps share one texture (near on the left half, far on the right): the
// aerial perspective is merged with the clouds and city lights into one shader,
// which is already close to the 16 texture units a GPU guarantees.
const atlas = new WebGLRenderTarget(SIZE * 2, SIZE, { type: FloatType, format: RedFormat, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: true })

/** what the shadows need of a loaded map tile (3d-tiles-renderer) */
interface Tile {
  children?: Tile[]
  refine?: string
  geometricError: number
  internal?: { hasRenderableContent?: boolean; hasUnrenderableContent?: boolean }
  engineData?: { scene?: Object3D | null; boundingVolume?: { getSphere: (s: Sphere) => void } | null }
}
export interface ShadowTiles {
  group: Object3D
  root?: Tile | null
  errorTarget: number
  hasCamera: (c: Camera) => boolean
  setCamera: (c: Camera) => boolean
  setResolution: (c: Camera, x: number, y: number) => boolean
}

const _sphere = new Sphere(), _v = new Vector3(), _m = new Matrix4()
/** can stand in for its parent: loaded, or an empty node whose children are (one still waiting for its list of children is not) */
const covers = (t: Tile): boolean => t.engineData?.scene != null || (t.internal?.hasRenderableContent !== true
  && !(t.internal?.hasUnrenderableContent === true && (t.children ?? []).length === 0) && (t.children ?? []).every(covers))

/**
 * Stand-ins for the tiles' meshes, drawn into the shadow maps. The tiles' own group only holds what
 * a camera sees right now: a building that left the picture took its shadow with it, so shadows came
 * and went as the camera turned. Here every loaded tile the map covers casts, seen or not.
 */
class Casters {
  readonly scene = new Scene()
  private readonly made = new WeakMap<Object3D, { mesh: Mesh; local: Matrix4 }[]>()
  constructor() { this.scene.matrixWorldAutoUpdate = false }

  /** the finest loaded tiles inside this sun camera's box, but no finer than `minError` (m) */
  pick(tiles: ShadowTiles, cam: OrthographicCamera, minError: number): Mesh[] {
    const out: Mesh[] = [], world = tiles.group.matrixWorld, toSun = _m.multiplyMatrices(cam.matrixWorldInverse, world)
    const outside = (t: Tile): boolean => {
      const bv = t.engineData?.boundingVolume
      if (bv == null) return false
      bv.getSphere(_sphere)
      if (!(_sphere.radius > 0)) return false
      const c = _v.copy(_sphere.center).applyMatrix4(toSun), r = _sphere.radius
      return Math.abs(c.x) > cam.right + r || Math.abs(c.y) > cam.top + r || -c.z < cam.near - r || -c.z > cam.far + r
    }
    const walk = (t: Tile): void => {
      if (outside(t)) return
      const own = t.engineData?.scene ?? null, kids = t.children ?? [], add = t.refine === 'ADD'
      const deeper = kids.length > 0 && (own == null || add || (t.geometricError > minError && kids.every(covers)))
      if (own != null && (!deeper || add)) for (const p of this.of(own)) { p.mesh.matrixWorld.multiplyMatrices(world, p.local); out.push(p.mesh) }
      if (deeper) for (const k of kids) walk(k)
    }
    if (tiles.root != null) walk(tiles.root)
    return out
  }

  private of(scene: Object3D): { mesh: Mesh; local: Matrix4 }[] {
    let list = this.made.get(scene)
    if (list == null) {
      list = []
      const go = (o: Object3D, parent: Matrix4 | null): void => {
        if (o.matrixAutoUpdate) o.updateMatrix()
        const local = parent == null ? o.matrix.clone() : new Matrix4().multiplyMatrices(parent, o.matrix)
        if ((o as Mesh).isMesh) {
          const mesh = new Mesh((o as Mesh).geometry, depthMaterial)
          mesh.matrixAutoUpdate = false; mesh.matrixWorldAutoUpdate = false; mesh.frustumCulled = false
          list!.push({ mesh, local })
        }
        for (const c of o.children) go(c, local)
      }
      go(scene, null)
      this.made.set(scene, list)
    }
    return list
  }
}

class Cascade {
  readonly slot: number
  constructor(slot: number) { this.slot = slot }
  readonly cam = new OrthographicCamera(-1, 1, 1, -1, 1, 1)
  /** camera view space -> sun view space */
  readonly view = new Matrix4()
  radius = 1
  /** where the map should be centred, from where it is (in map widths): the hand-over follows this, smoothly */
  readonly shift = new Vector2()
  /** what the map holds: drawn again only when the sun camera or the tiles change */
  private drawn: Mesh[] = []
  private readonly at = new Matrix4()
  draws = 0
  private idle = 0

  /** aim at `center`; `anchor`: a fixed point nearby that the texel grid hangs from */
  aim(center: Vector3, anchor: Vector3, sun: Vector3, radius: number, height: number): void {
    this.radius = radius
    // light-space basis; snap the centre to the texel grid so edges don't crawl. The grid is measured
    // from the anchor: from the Earth's centre, 6,400 km away, the sun's tiny turn as the camera moves
    // east or west was enough to shift it
    const up = Math.abs(sun.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0)
    const right = new Vector3().crossVectors(up, sun).normalize()
    const top = new Vector3().crossVectors(sun, right)
    const texel = 2 * radius / SIZE, d = center.clone().sub(anchor)
    // it moves in whole steps of many texels, so it is drawn only now and then as the camera moves
    const step = STEP * texel, x = d.dot(right), y = d.dot(top)
    const a = Math.round(x / step) * step
    const b = Math.round(y / step) * step
    this.shift.set((x - a) / (2 * radius), (y - b) / (2 * radius))
    // along the sun nothing shows, so it only has to be near enough: in steps, to draw the map less often
    const c = Math.round(d.dot(sun) / 200) * 200
    const snapped = anchor.clone().addScaledVector(right, a).addScaledVector(top, b).addScaledVector(sun, c)
    const cam = this.cam
    cam.left = -radius; cam.right = radius; cam.top = radius; cam.bottom = -radius
    cam.near = 1; cam.far = height * 2
    cam.position.copy(snapped).addScaledVector(sun, height)
    cam.up.copy(top)
    cam.lookAt(snapped)
    cam.updateProjectionMatrix()
    cam.updateMatrixWorld(true)
  }

  render(gl: WebGLRenderer, casters: Casters, tiles: ShadowTiles, minError: number, every: boolean): void {
    // standing still, look for newly loaded tiles only now and then (exports: always)
    const same = this.at.equals(this.cam.matrixWorld)
    if (same && !every && ++this.idle % 6 !== 0) return
    const list = casters.pick(tiles, this.cam, minError)
    if (same && list.length === this.drawn.length && list.every((m, i) => m === this.drawn[i])) return
    this.drawn = list; this.at.copy(this.cam.matrixWorld); this.draws++
    const prevTarget = gl.getRenderTarget()
    const prevAutoClear = gl.autoClear
    const prevClear = gl.getClearColor(new Color())
    const prevAlpha = gl.getClearAlpha()
    atlas.viewport.set(this.slot * SIZE, 0, SIZE, SIZE)
    atlas.scissor.set(this.slot * SIZE, 0, SIZE, SIZE)
    atlas.scissorTest = true
    gl.setRenderTarget(atlas)
    // 0 = nothing between this texel and the sun (real distances are >= near = 1 m)
    gl.setClearColor(0x000000, 0)
    gl.clear(true, true, false)
    gl.autoClear = false
    casters.scene.children = list
    try { gl.render(casters.scene, this.cam) } finally { casters.scene.children = [] }
    gl.autoClear = prevAutoClear
    gl.setClearColor(prevClear, prevAlpha)
    gl.setRenderTarget(prevTarget)
    atlas.scissorTest = false
    atlas.viewport.set(0, 0, SIZE * 2, SIZE)
    atlas.scissor.set(0, 0, SIZE * 2, SIZE)
  }
}

/** the near map's half width: a few fixed sizes, so its texels keep their place while the camera climbs */
export function nearRadius(agl: number, now: number): number {
  const want = Math.min(2500, Math.max(350, agl * 1.6))
  let i = Math.max(0, Math.ceil(2 * Math.log2(want / 350) - 1e-6))
  const size = (k: number): number => 350 * 2 ** (k / 2)
  // coming down, keep the larger one until well inside the smaller
  if (size(i + 1) === now && agl * 1.6 > size(i) * 0.9) i++
  return size(i)
}

export class SunShadows {
  private near = new Cascade(0)
  private far = new Cascade(1)
  private readonly casters = new Casters()
  private readonly anchor = new Vector3()
  private readonly sun = new Vector3()
  readonly uniforms = {
    dclShadow: new Uniform(atlas.texture),
    dclShadowView0: new Uniform(this.near.view),
    dclShadowView1: new Uniform(this.far.view),
    dclShadowRadius: new Uniform(new Vector2(1, 1)),
    /** near xy, far zw: how far the wanted centre is from the map's, in map widths */
    dclShadowShift: new Uniform(new Vector4()),
    dclShadowTexel: new Uniform(1 / SIZE),
    dclShadowOn: new Uniform(0),
    /** dev: 1 shows sun visibility (red) against n·l (green) */
    dclShadowDebug: new Uniform(0),
  }

  /**
   * Bring the shadow maps up to date. `sunNow` is the unit sun direction in world space,
   * `agl` the camera's height above the street (steady: not above each roof it passes).
   */
  update(gl: WebGLRenderer, tiles: ShadowTiles, camera: Camera, sunNow: Vector3, sunElevationDeg: number, agl: number, pxAngle: number, exact: boolean): void {
    const on = sunElevationDeg > -1 && tiles.root != null
    this.uniforms.dclShadowOn.value = on ? Math.min(1, (sunElevationDeg + 1) / 2) : 0
    if (!on) return
    // near map: about the ground the camera sees close up
    const r0 = nearRadius(agl, this.near.radius)
    const r1 = r0 * FAR_SCALE
    const fwd = new Vector3(0, 0, -1).transformDirection(camera.matrixWorld)
    const pos = new Vector3().setFromMatrixPosition(camera.matrixWorld)
    const up = pos.clone().normalize()
    if (pos.distanceTo(this.anchor) > 20000) this.anchor.copy(pos)
    // the sun in steps of 2e-5 rad (its own movement in 0.3 s; 7 cm across the wide map): its direction
    // also changes by a hair with every camera shake, and each change would mean drawing both maps again
    if (this.sun.distanceTo(sunNow) > 2e-5) this.sun.copy(sunNow)
    const sun = this.sun
    // centre each map on the ground under the line of sight: a centre in the
    // air slides the map off along the sun (≈ height / tan elevation) onto
    // ground the camera doesn't see, where no tiles are loaded
    const onGround = (dist: number): Vector3 => {
      const c = pos.clone().addScaledVector(fwd, dist)
      return c.addScaledVector(up, -(agl + c.clone().sub(pos).dot(up)))
    }
    const down = Math.max(0.05, -fwd.dot(up))
    const groundDist = agl / down
    // long shadows at low sun come from far beyond the map: raise the sun camera
    const height = 250 * Math.ceil(Math.min(12000, 1500 + 600 / Math.max(0.05, Math.sin(Math.max(sunElevationDeg, 1) * Math.PI / 180))) / 250)
    this.near.aim(onGround(Math.min(groundDist, r0 * 0.75)), this.anchor, sun, r0, height)
    this.far.aim(onGround(Math.min(groundDist, r1) * 0.9 + r1 * 0.1), this.anchor, sun, r1, height)
    this.track(tiles)
    // no finer than the picture shows the buildings at the near end of each map: error (m) = pixels x angle x distance
    const e = tiles.errorTarget * pxAngle
    this.near.render(gl, this.casters, tiles, e * Math.max(40, agl * 0.5), exact)
    this.far.render(gl, this.casters, tiles, e * r0 * 0.75, exact)
    ;(this.uniforms.dclShadowShift.value as Vector4).set(this.near.shift.x, this.near.shift.y, this.far.shift.x, this.far.shift.y)
    // the view matrices map *this* frame's camera into sun space
    this.near.view.multiplyMatrices(this.near.cam.matrixWorldInverse, camera.matrixWorld)
    this.far.view.multiplyMatrices(this.far.cam.matrixWorldInverse, camera.matrixWorld)
    ;(this.uniforms.dclShadowRadius.value as Vector2).set(this.near.radius, this.far.radius)
  }

  /** Have `tiles` also load what the shadow cameras see (coarsely), so buildings outside the frame still cast into it. */
  private track(tiles: ShadowTiles): void {
    // Tile detail for the shadow cameras is fixed in metres whatever the export quality. At Ultra
    // (errorTarget 1.5) the near one once asked for full detail over its whole box, which at a low
    // sun is a strip kilometres long: Tokyo at dawn, 9,620 tiles (~2.6 GB) for the shadow camera
    // alone, more than the cache can spare, so exports kept splitting pieces down to nothing and
    // failed. At 11 m: 1,082 tiles.
    for (const [c, metres] of [[this.near, 20 * this.near.radius / 350], [this.far, 60 * this.near.radius / 350]] as [Cascade, number][]) {
      if (!tiles.hasCamera(c.cam)) { tiles.setCamera(c.cam); this.trackedRes[c.slot] = 0 }
      const res = Math.round(Math.max(16, 2 * c.radius / metres * tiles.errorTarget))
      if (res !== this.trackedRes[c.slot]) { tiles.setResolution(c.cam, res, res); this.trackedRes[c.slot] = res }
    }
  }
  private readonly trackedRes = [0, 0]

  /** dev: the shadow atlas, for inspection */
  get atlas(): WebGLRenderTarget { return atlas }

  dispose(): void { /* the atlas is shared by every instance and lives with the page */ }
}
