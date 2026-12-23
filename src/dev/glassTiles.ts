// TEST ONLY (dev server): the loaded map tiles as one batch, with a small copy of each photo, for the mirrored
// city (glassCity.ts). Drawing the tiles one by one costs about 4 ms of processor time per direction; the batch
// takes one call, so all four directions can be drawn every frame.
import {
  BatchedMesh, BufferAttribute, BufferGeometry, ClampToEdgeWrapping, Float32BufferAttribute, LinearFilter, LinearMipmapLinearFilter, Matrix4, Mesh, NoBlending, Scene, ShaderMaterial,
  Camera, Sphere, Uniform, Vector3, WebGLArrayRenderTarget, type MeshBasicMaterial, type Object3D, type Texture, type WebGLRenderer, type WebGLRenderTarget,
} from 'three'

const SIZE = 128, MAX = 1024, PER_FRAME = 12
/** detail the mirror needs: metres of error per metre away (its panorama has a third of a degree a pixel), and how far it reaches */
const FINE = 0.025, REACH = 6000

interface Tile {
  children?: Tile[]; refine?: string; geometricError: number; internal?: { hasRenderableContent?: boolean }
  engineData?: { scene?: Object3D | null; boundingVolume?: { getSphere: (s: Sphere) => void } | null }
}
export interface TileTree { group: Object3D; root?: Tile | null }
const covers = (t: Tile): boolean => t.engineData?.scene != null || (t.internal?.hasRenderableContent !== true && (t.children ?? []).every(covers))
interface Slot { geo: number; id: number; room: number }

export class GlassTiles {
  readonly stats = { tiles: 0, waiting: 0, rebuilt: 0 }
  private readonly photos = new WebGLArrayRenderTarget(SIZE, SIZE, MAX, { depthBuffer: false, generateMipmaps: true, minFilter: LinearMipmapLinearFilter, magFilter: LinearFilter, wrapS: ClampToEdgeWrapping, wrapT: ClampToEdgeWrapping })
  private readonly mat = new ShaderMaterial({
    blending: NoBlending, uniforms: { photos: new Uniform(this.photos.texture) },
    vertexShader: `#include <batching_pars_vertex>
      varying vec2 vUv; flat varying float vLayer;
      void main() { vLayer = getIndirectIndex(gl_DrawID); vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * getBatchingMatrix(vLayer) * vec4(position, 1.); }`,
    fragmentShader: 'uniform highp sampler2DArray photos; varying vec2 vUv; flat varying float vLayer; void main() { vec3 c = texture(photos, vec3(vUv, vLayer)).rgb; gl_FragColor = vec4(c * c, 1.); }',
  })
  private readonly small = new ShaderMaterial({
    depthTest: false, depthWrite: false, blending: NoBlending, uniforms: { map: new Uniform<Texture | null>(null) },
    vertexShader: 'varying vec2 vUv; void main() { vUv = position.xy * .5 + .5; gl_Position = vec4(position.xy, 0., 1.); }',
    // stored as a square root: 8 bits are enough that way
    fragmentShader: `uniform sampler2D map; varying vec2 vUv;
      void main() { vec3 c = vec3(0.); for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) c += texture(map, vUv + (vec2(float(x), float(y)) - 1.5) / ${(4 * SIZE).toFixed(1)}).rgb; gl_FragColor = vec4(sqrt(c / 16.), 1.); }`,
  })
  private readonly smallScene = new Scene()
  private readonly scene = new Scene()
  private readonly flat = new Camera()
  private batch: BatchedMesh | null = null
  private readonly has = new Map<Mesh, Slot>()
  private free: Slot[] = []
  /** where the batch's own origin is, in the tile group's frame (tiles sit millions of metres from its centre) */
  private readonly anchor = new Vector3()
  private room = 1_500_000
  private full = false

  constructor() {
    const g = new BufferGeometry(); g.setAttribute('position', new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
    const q = new Mesh(g, this.small); q.frustumCulled = false; this.smallScene.add(q)
    this.scene.matrixWorldAutoUpdate = false
  }

  private want = new Map<Mesh, Matrix4>()
  private readonly wantAt = new Vector3(Infinity)
  private age = 0
  private readonly local = new WeakMap<Object3D, [Mesh, Matrix4][]>()

  /**
   * The loaded tiles around the eye (group frame), seen or not, no finer than the mirror can show. (The ones on
   * screen alone: a long lens brings in thousands of fine ones, more than the batch holds, and it was built anew every frame.)
   */
  private pick(tree: TileTree, eye: Vector3): Map<Mesh, Matrix4> {
    const out = new Map<Mesh, Matrix4>(), s = new Sphere()
    const walk = (t: Tile): void => {
      let d = 0
      const bv = t.engineData?.boundingVolume
      if (bv != null) { bv.getSphere(s); if (s.radius > 0) d = Math.max(0, s.center.distanceTo(eye) - s.radius) }
      if (d > REACH) return
      const own = t.engineData?.scene ?? null, kids = t.children ?? [], add = t.refine === 'ADD'
      const deeper = kids.length > 0 && (own == null || add || (t.geometricError > Math.max(6, d * FINE) && kids.every(covers)))
      if (own != null && (!deeper || add)) for (const [m, at] of this.meshes(own)) out.set(m, at)
      if (deeper) for (const k of kids) walk(k)
    }
    if (tree.root != null) walk(tree.root)
    return out
  }

  /** a tile's meshes, with their place in the tile group's frame */
  private meshes(scene: Object3D): [Mesh, Matrix4][] {
    let list = this.local.get(scene)
    if (list == null) {
      list = []
      const go = (o: Object3D, parent: Matrix4 | null): void => {
        if (o.matrixAutoUpdate) o.updateMatrix()
        const at = parent == null ? o.matrix.clone() : new Matrix4().multiplyMatrices(parent, o.matrix), m = o as Mesh
        if (m.isMesh && (m.material as MeshBasicMaterial).map != null && m.geometry.getAttribute('uv') != null) list!.push([m, at])
        for (const c of o.children) go(c, at)
      }
      go(scene, null)
      this.local.set(scene, list)
    }
    return list
  }

  /** bring the batch up to date with the loaded tiles; eye: the camera, in the world */
  update(gl: WebGLRenderer, tree: TileTree, eye: Vector3): void {
    const group = tree.group, e = group.worldToLocal(eye.clone())
    if (this.age++ % 15 === 0 || e.distanceTo(this.wantAt) > 25) { this.want = this.pick(tree, e); this.wantAt.copy(e); if (this.want.size <= MAX) this.full = false }
    const now = this.want, add: Mesh[] = []
    for (const m of now.keys()) if (!this.has.has(m)) add.push(m)
    if (this.batch == null || e.distanceTo(this.anchor) > 20000) this.reset(e)
    this.stats.waiting = Math.max(0, add.length - PER_FRAME)
    // old ones stay until all the new ones are in, so the mirror never shows a hole
    if (this.stats.waiting === 0) for (const [m, s] of this.has) if (!now.has(m)) { this.has.delete(m); this.batch!.setVisibleAt(s.id, false); this.free.push(s) }
    let put = add.slice(0, PER_FRAME)
    if (!this.full && !put.every(m => this.place(m))) {
      // full: start over, tightly packed, with more room if it needs it
      this.stats.rebuilt++
      let need = 0; for (const m of now.keys()) need += room(count(m))
      this.room = Math.max(this.room, Math.ceil(need * 1.5))
      this.reset(e); put = [...now.keys()].slice(0, MAX)
      this.full = now.size > MAX // (no room for all of them whatever we do: leave it at this until the set changes)
      for (const m of put) this.place(m)
    }
    // their photos, small; the mipmaps once, after the last
    const back = gl.getRenderTarget(), auto = gl.autoClear
    gl.autoClear = false
    put = put.filter(m => this.has.has(m))
    put.forEach((m, i) => {
      this.small.uniforms.map.value = (m.material as MeshBasicMaterial).map
      this.photos.texture.generateMipmaps = i === put.length - 1
      gl.setRenderTarget(this.photos, this.has.get(m)!.id); gl.render(this.smallScene, this.flat)
    })
    this.photos.texture.generateMipmaps = true; this.small.uniforms.map.value = null
    gl.autoClear = auto; gl.setRenderTarget(back)
    this.batch!.matrixWorld.multiplyMatrices(group.matrixWorld, new Matrix4().setPosition(this.anchor))
    this.stats.tiles = this.has.size
  }

  draw(gl: WebGLRenderer, cam: Camera, target: WebGLRenderTarget): void {
    gl.setRenderTarget(target); gl.render(this.scene, cam)
  }

  private place(m: Mesh): boolean {
    const b = this.batch!, n = count(m); let best = -1
    this.free.forEach((s, i) => { if (s.room >= n && s.room <= n * 2.5 && (best < 0 || s.room < this.free[best].room)) best = i })
    const src = m.geometry.index != null ? m.geometry.toNonIndexed() : m.geometry, g = new BufferGeometry()
    g.setAttribute('position', plain(src.getAttribute('position') as BufferAttribute)); g.setAttribute('uv', plain(src.getAttribute('uv') as BufferAttribute))
    let s: Slot
    if (best >= 0) { s = this.free.splice(best, 1)[0]; b.setGeometryAt(s.geo, g); b.setVisibleAt(s.id, true) } else {
      const r = room(n)
      if (b.instanceCount >= MAX || b.unusedVertexCount < r) return false
      const geo = b.addGeometry(g, r); s = { geo, id: b.addInstance(geo), room: r }
    }
    const at = this.want.get(m)!
    b.setMatrixAt(s.id, new Matrix4().makeTranslation(-this.anchor.x, -this.anchor.y, -this.anchor.z).multiply(at))
    this.has.set(m, s)
    return true
  }

  private reset(at: Vector3): void {
    if (this.batch != null) { this.scene.remove(this.batch); this.batch.dispose() }
    this.has.clear(); this.free = []; this.anchor.copy(at)
    this.batch = new BatchedMesh(MAX, this.room, 0, this.mat)
    this.batch.sortObjects = false; this.batch.frustumCulled = false; this.batch.matrixAutoUpdate = false; this.batch.matrixWorldAutoUpdate = false
    this.scene.add(this.batch)
  }

  dispose(): void { this.batch?.dispose(); this.photos.dispose(); this.mat.dispose(); this.small.dispose(); (this.smallScene.children[0] as Mesh).geometry.dispose() }
}

const count = (m: Mesh): number => m.geometry.index?.count ?? m.geometry.getAttribute('position').count
/** a few sizes only, so a tile that goes leaves a place another one fits */
const room = (n: number): number => Math.ceil(1.25 ** Math.ceil(Math.log(Math.max(n, 100)) / Math.log(1.25)))
function plain(a: BufferAttribute): BufferAttribute {
  if (a.array instanceof Float32Array && !(a as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) return a
  const o = new Float32Array(a.count * a.itemSize)
  for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) o[i * a.itemSize + k] = a.getComponent(i, k)
  return new BufferAttribute(o, a.itemSize)
}
