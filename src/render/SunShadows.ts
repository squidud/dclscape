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
  Color, DoubleSide, FloatType, Matrix4, NearestFilter, Object3D, OrthographicCamera, RedFormat, ShaderMaterial, Uniform, Vector2,
  Vector3, WebGLRenderTarget, type Camera, type WebGLRenderer,
} from 'three'

const SIZE = 2048
const FAR_SCALE = 5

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

class Cascade {
  readonly slot: number
  constructor(slot: number) { this.slot = slot }
  readonly cam = new OrthographicCamera(-1, 1, 1, -1, 1, 1)
  /** camera view space -> sun view space */
  readonly view = new Matrix4()
  radius = 1

  render(gl: WebGLRenderer, objects: Object3D[], camera: Camera, center: Vector3, sun: Vector3, radius: number, height: number): void {
    this.radius = radius
    // light-space basis; snap the centre to the texel grid so edges don't crawl
    const up = Math.abs(sun.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0)
    const right = new Vector3().crossVectors(up, sun).normalize()
    const top = new Vector3().crossVectors(sun, right)
    const texel = 2 * radius / SIZE
    const a = Math.round(center.dot(right) / texel) * texel
    const b = Math.round(center.dot(top) / texel) * texel
    const c = center.dot(sun)
    const snapped = right.clone().multiplyScalar(a).addScaledVector(top, b).addScaledVector(sun, c)
    const cam = this.cam
    cam.left = -radius; cam.right = radius; cam.top = radius; cam.bottom = -radius
    cam.near = 1; cam.far = height * 2
    cam.position.copy(snapped).addScaledVector(sun, height)
    cam.up.copy(top)
    cam.lookAt(snapped)
    cam.updateProjectionMatrix()
    cam.updateMatrixWorld(true)
    this.view.multiplyMatrices(cam.matrixWorldInverse, camera.matrixWorld)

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
    // three only honours overrideMaterial on a Scene: draw the whole scene with
    // everything but the shadow casters hidden
    const root = objects[0]
    let scene: Object3D = root
    while (scene.parent != null) scene = scene.parent
    const keep = new Set<Object3D>()
    for (const o of objects) for (let x: Object3D | null = o; x != null; x = x.parent) keep.add(x)
    const hidden: Object3D[] = []
    scene.traverse(x => {
      if (x.visible && !keep.has(x) && x.parent != null && keep.has(x.parent) && !objects.includes(x.parent)) { x.visible = false; hidden.push(x) }
    })
    const sc = scene as Object3D & { isScene?: boolean; overrideMaterial?: ShaderMaterial | null; background?: unknown; environment?: unknown }
    const prevOverride = sc.overrideMaterial, prevBg = sc.background, prevEnv = sc.environment
    sc.overrideMaterial = depthMaterial
    sc.background = null
    sc.environment = null
    try { gl.render(scene, cam) } finally {
      sc.overrideMaterial = prevOverride ?? null
      sc.background = prevBg
      sc.environment = prevEnv
      for (const x of hidden) x.visible = true
    }
    gl.autoClear = prevAutoClear
    gl.setClearColor(prevClear, prevAlpha)
    gl.setRenderTarget(prevTarget)
    atlas.scissorTest = false
    atlas.viewport.set(0, 0, SIZE * 2, SIZE)
    atlas.scissor.set(0, 0, SIZE * 2, SIZE)
  }
}

export class SunShadows {
  private near = new Cascade(0)
  private far = new Cascade(1)
  private frame = 0
  readonly uniforms = {
    dclShadow: new Uniform(atlas.texture),
    dclShadowView0: new Uniform(this.near.view),
    dclShadowView1: new Uniform(this.far.view),
    dclShadowRadius: new Uniform(new Vector2(1, 1)),
    dclShadowTexel: new Uniform(1 / SIZE),
    dclShadowOn: new Uniform(0),
    /** dev: 1 shows sun visibility (red) against n·l (green) */
    dclShadowDebug: new Uniform(0),
  }

  /**
   * Re-render the shadow maps. `sun` is the unit sun direction in world space,
   * `agl` the camera's height above the ground.
   */
  update(gl: WebGLRenderer, objects: Object3D[], camera: Camera, sun: Vector3, sunElevationDeg: number, agl: number, every = 1): void {
    const on = sunElevationDeg > -1 && objects.length > 0
    this.uniforms.dclShadowOn.value = on ? Math.min(1, (sunElevationDeg + 1) / 2) : 0
    if (!on) return
    this.frame++
    // near map: about the ground the camera sees close up
    const r0 = Math.min(2500, Math.max(350, agl * 1.6))
    const r1 = r0 * FAR_SCALE
    const fwd = new Vector3(0, 0, -1).transformDirection(camera.matrixWorld)
    const pos = new Vector3().setFromMatrixPosition(camera.matrixWorld)
    const up = pos.clone().normalize()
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
    const height = Math.min(12000, 1500 + 600 / Math.max(0.05, Math.sin(Math.max(sunElevationDeg, 1) * Math.PI / 180)))
    if (this.frame % every === 0) this.near.render(gl, objects, camera, onGround(Math.min(groundDist, r0 * 0.75)), sun, r0, height)
    if (this.frame % (every * 3) === 0 || this.frame <= 1) this.far.render(gl, objects, camera, onGround(Math.min(groundDist, r1) * 0.9 + r1 * 0.1), sun, r1, height)
    // the view matrices map *this* frame's camera into sun space
    this.near.view.multiplyMatrices(this.near.cam.matrixWorldInverse, camera.matrixWorld)
    this.far.view.multiplyMatrices(this.far.cam.matrixWorldInverse, camera.matrixWorld)
    ;(this.uniforms.dclShadowRadius.value as Vector2).set(this.near.radius, this.far.radius)
  }

  /** Have `tiles` also load what the near shadow camera sees (coarsely), so buildings just outside the frame still cast into it. */
  track(tiles: { hasCamera: (c: Camera) => boolean; setCamera: (c: Camera) => boolean; setResolution: (c: Camera, x: number, y: number) => boolean; errorTarget: number } | null): void {
    if (tiles == null) return
    if (!tiles.hasCamera(this.near.cam)) { tiles.setCamera(this.near.cam); this.trackedRes = 0 }
    // Tile detail for the shadow camera stays at the preview's (errorTarget 8
    // at 512 px) whatever the export quality. At Ultra (errorTarget 1.5) it
    // asked for full detail over its whole box, which at a low sun is a strip
    // kilometres long: Tokyo at dawn, 9,620 tiles (~2.6 GB) for the shadow
    // camera alone, more than the cache can spare, so exports kept splitting
    // pieces down to nothing and failed. At this resolution: 1,082 tiles.
    const res = Math.round(Math.min(512, Math.max(64, (512 * tiles.errorTarget) / 8)))
    if (res !== this.trackedRes) { tiles.setResolution(this.near.cam, res, res); this.trackedRes = res }
  }
  private trackedRes = 0

  /** dev: the shadow atlas, for inspection */
  get atlas(): WebGLRenderTarget { return atlas }

  dispose(): void { /* the atlas is shared by every instance and lives with the page */ }
}
