// TEST ONLY (dev server): a panorama of the real city and sky around the camera, for the panes to mirror.
// The tiles already in memory (the ones behind the camera are there for the shadows) are drawn in four
// directions every frame (any less often, and the reflections visibly jump), given simple daylight, and laid into a 1024 x 512 map (east-north-up).
import {
  BufferGeometry, ClampToEdgeWrapping, DepthTexture, Float32BufferAttribute, FloatType, HalfFloatType, LinearFilter, Matrix3, Matrix4, Mesh, NoBlending, PerspectiveCamera, RepeatWrapping, Scene,
  ShaderMaterial, Uniform, Vector3, WebGLRenderTarget, type Camera, type Texture, type WebGLRenderer,
} from 'three'

const W = 264, H = 304, UP = 50 * Math.PI / 180, SIDE = Math.tan(47 * Math.PI / 180) // a quarter turn wide and a little over, 50 degrees up and down
const NEAR = 1, FAR = 6000

export class GlassCity {
  readonly target = new WebGLRenderTarget(1024, 512, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter, wrapS: RepeatWrapping, wrapT: ClampToEdgeWrapping })
  private readonly photo = new WebGLRenderTarget(W, H, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthTexture: new DepthTexture(W, H, FloatType) })
  private readonly cam = new PerspectiveCamera(100, SIDE / Math.tan(UP), NEAR, FAR)
  private readonly scene = new Scene()
  private readonly mat: ShaderMaterial

  constructor() {
    this.cam.matrixAutoUpdate = false
    this.mat = new ShaderMaterial({
      depthTest: false, depthWrite: false, blending: NoBlending,
      uniforms: { photo: new Uniform(this.photo.texture), dep: new Uniform(this.photo.depthTexture), sky: new Uniform<Texture | null>(null), side: new Uniform(0), cloud: new Uniform(0), sun: new Uniform(new Vector3()), sunDir: new Uniform(new Vector3()) },
      // only this direction's quarter of the map
      vertexShader: 'uniform float side; varying vec2 vUv; void main() { vUv = vec2((side + position.x * .5 + .5) / 4., position.y * .5 + .5); gl_Position = vec4(vUv * 2. - 1., 0., 1.); }',
      fragmentShader: `
        uniform sampler2D photo; uniform sampler2D dep; uniform sampler2D sky; uniform float side; uniform float cloud; uniform vec3 sun; uniform vec3 sunDir; varying vec2 vUv;
        vec3 skyAt(float az, float el) { vec3 c = texture(sky, vec2(az, el / 3.14159265 + .5)).rgb; return mix(c, vec3(dot(c, vec3(.2126, .7152, .0722)) * 1.25), .8 * cloud); }
        // the photo's place for a direction (x right, y up, z ahead), and the surface point there
        vec2 place(vec3 d) { return vec2(d.x / ${SIDE.toFixed(6)}, d.y / ${Math.tan(UP).toFixed(6)}) / d.z * .5 + .5; }
        float away(vec2 s) { float z = texture(dep, s).r; return z >= .999999 ? -1. : ${(NEAR * FAR).toFixed(1)} / (${FAR.toFixed(1)} - z * ${(FAR - NEAR).toFixed(1)}); }
        vec3 point(vec2 s) { vec2 q = s * 2. - 1.; return vec3(q.x * ${SIDE.toFixed(6)}, q.y * ${Math.tan(UP).toFixed(6)}, 1.) * away(s); }
        void main() {
          float el = (vUv.y - .5) * 3.14159265, off = (vUv.x * 4. - side - .5) * 1.57079633, mid = (side + .5) * 1.57079633 - 3.14159265;
          // map: azimuth turns left (east to north), the photo's x runs right
          vec3 d = vec3(-sin(off) * cos(el), sin(el), cos(off) * cos(el));
          vec3 high = skyAt(vUv.x, max(el, .02)), overhead = skyAt(vUv.x, .9), ground = .35 * texture(sky, vec2(vUv.x, .36)).rgb + .15 * overhead;
          vec3 c = el < 0. ? mix(high, ground, smoothstep(0., .12, -el)) : high;
          vec2 s = place(d);
          if (d.z > 0. && min(s.x, s.y) >= 0. && max(s.x, s.y) <= 1. && away(s) > 0.) {
            // (on pixel centres: between them the distance is a neighbour's, which skews the slope)
            vec2 z = vec2(${W.toFixed(1)}, ${H.toFixed(1)}), g = (floor(s * z) + .5) / z, t = vec2(2. / z.x, 0.), u = vec2(0., 2. / z.y);
            vec3 p = point(g), a = point(g + t), b = point(g - t), e = point(g + u), f = point(g - u);
            vec3 dx = abs(a.z - p.z) < abs(p.z - b.z) ? a - p : p - b, dy = abs(e.z - p.z) < abs(p.z - f.z) ? e - p : p - f;
            vec3 n = normalize(cross(dy, dx)); if (dot(n, p) > 0.) n = -n;
            // photo axes -> east, north, up
            vec3 ahead = vec3(cos(mid), sin(mid), 0.), right = vec3(sin(mid), -cos(mid), 0.), N = right * n.x + vec3(0., 0., 1.) * n.y + ahead * n.z;
            vec3 dome = 3.14159265 * overhead * 1.4 * (.55 + .45 * N.z), light = dome + .7 * sun * max(dot(N, sunDir), 0.);
            vec3 lit = texture(photo, s).rgb * ${(2 / Math.PI / Math.PI).toFixed(6)} * light;
            c = mix(lit, high, 1. - exp(-length(p) / 9000.));
          }
          gl_FragColor = vec4(c, 1.);
        }`,
    })
    const g = new BufferGeometry(); g.setAttribute('position', new Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0], 3))
    const q = new Mesh(g, this.mat); q.frustumCulled = false; this.scene.add(q)
  }

  /** rot: world -> east-north-up, inv: back; draw: the tiles alone, seen by a camera */
  render(gl: WebGLRenderer, pos: Vector3, rot: Matrix3, inv: Matrix3, sky: Texture, w: { cloud: number; sun: Vector3; sunDir: Vector3 }, draw: (c: Camera, t: WebGLRenderTarget) => void): void {
    for (let k = 0; k < 4; k++) this.draw(gl, k, pos, rot, inv, sky, w, draw)
  }

  private draw(gl: WebGLRenderer, k: number, pos: Vector3, rot: Matrix3, inv: Matrix3, sky: Texture, w: { cloud: number; sun: Vector3; sunDir: Vector3 }, draw: (c: Camera, t: WebGLRenderTarget) => void): void {
    const a = (k + .5) * Math.PI / 2 - Math.PI, back = gl.getRenderTarget(), auto = gl.autoClear
    const right = new Vector3(Math.sin(a), -Math.cos(a), 0).applyMatrix3(inv), up = new Vector3(0, 0, 1).applyMatrix3(inv), behind = new Vector3(-Math.cos(a), -Math.sin(a), 0).applyMatrix3(inv)
    this.cam.matrix.copy(new Matrix4().makeBasis(right, up, behind)).setPosition(pos)
    this.cam.updateMatrixWorld(true)
    gl.autoClear = true
    draw(this.cam, this.photo)
    const u = this.mat.uniforms
    u.sky.value = sky; u.side.value = k; u.cloud.value = w.cloud; (u.sun.value as Vector3).copy(w.sun); (u.sunDir.value as Vector3).copy(w.sunDir).applyMatrix3(rot)
    gl.setRenderTarget(this.target)
    gl.autoClear = false
    gl.render(this.scene, this.cam)
    gl.autoClear = auto
    gl.setRenderTarget(back)
  }

  dispose(): void { this.target.dispose(); this.photo.dispose(); this.mat.dispose() }
}
