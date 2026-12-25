// How the camera and lens models are drawn: a technical line drawing. White outlines, thinner
// lines for edges and joints, flat dark greys, no perspective; the lens glass keeps its real reflections.

import {
  BackSide, BoxGeometry, Color, DoubleSide, FloatType, HalfFloatType, LinearFilter, Mesh, MeshBasicMaterial, NearestFilter, NoBlending, OrthographicCamera,
  PlaneGeometry, PMREMGenerator, Scene, ShaderMaterial, Vector3, WebGLRenderer, WebGLRenderTarget, type BufferAttribute, type Material, type Object3D, type Texture,
} from 'three'

/** what the lens glass reflects: a dark room with a large overhead softbox and strips */
function studioEnvironment(renderer: WebGLRenderer): Texture {
  const s = new Scene()
  s.add(new Mesh(new BoxGeometry(20, 12, 20), new MeshBasicMaterial({ color: new Color(0.1, 0.105, 0.115), side: BackSide })))
  const lamp = (w: number, h: number, k: number, tint: string, p: [number, number, number]): void => {
    const m = new Mesh(new PlaneGeometry(w, h), new MeshBasicMaterial({ color: new Color(tint).multiplyScalar(k) }))
    m.position.set(...p)
    m.lookAt(0, 0, 0)
    s.add(m)
  }
  lamp(9, 6, 7, '#fff8ee', [-2, 5.8, 3])
  lamp(2.2, 8, 9, '#ffffff', [-8.5, 1.5, 3.5])
  lamp(1.6, 8, 8, '#e6efff', [8.8, 1.5, -1.5])
  lamp(7, 1.6, 4, '#eaf1ff', [2, 2.5, -9])
  lamp(5, 3, 1.2, '#ffffff', [3, 0.5, 9.4])
  const pm = new PMREMGenerator(renderer)
  const t = pm.fromScene(s, 0.015, 0.1, 60).texture
  pm.dispose()
  disposeModel(s)
  return t
}

export function disposeModel(o: Object3D): void {
  o.traverse(c => {
    if (!(c instanceof Mesh)) return
    c.geometry.dispose()
    ;(c.material as Material).dispose()
  })
}

const FS = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }'

function makeStudio() {
  const r = new WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: true })
  r.setPixelRatio(1)
  r.autoClear = false
  r.localClippingEnabled = true
  r.setClearColor(0x000000, 0)
  const s = new Scene()
  s.environment = studioEnvironment(r)
  const colour = new WebGLRenderTarget(4, 4, { type: HalfFloatType })
  const shape = new WebGLRenderTarget(4, 4, { type: FloatType, minFilter: NearestFilter, magFilter: NearestFilter })
  const big = new WebGLRenderTarget(4, 4, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
  // what the lines are found from: which way a surface faces, which part it is (ribs negative) and its depth
  const outline = new ShaderMaterial({
    side: DoubleSide, clipping: true, blending: NoBlending,
    vertexShader: `#include <clipping_planes_pars_vertex>
      attribute float groove; attribute float part; varying vec3 vN; varying float vZ; varying float vI;
      void main(){ vec4 mvPosition = modelViewMatrix * vec4(position, 1.0); vN = normalMatrix * normal; vZ = -mvPosition.z; vI = groove > 0.0 ? -part : part;
        #include <clipping_planes_vertex>
        gl_Position = projectionMatrix * mvPosition; }`,
    fragmentShader: `#include <clipping_planes_pars_fragment>
      varying vec3 vN; varying float vZ; varying float vI;
      void main(){
        #include <clipping_planes_fragment>
        vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n; gl_FragColor = vec4(n.xy, vI, vZ); }`,
  })
  const lines = new ShaderMaterial({
    uniforms: { t: { value: colour.texture }, g: { value: shape.texture }, px: { value: new Vector3() }, wide: { value: 2 } }, vertexShader: FS, depthTest: false, depthWrite: false, blending: NoBlending,
    // px: one pixel (x, y) and its size in millimetres (z); wide: width of the outer lines in pixels
    fragmentShader: `uniform sampler2D t, g; uniform vec3 px; uniform float wide; varying vec2 vUv;
      vec3 face(vec4 q){ return vec3(q.xy, sqrt(max(0.0, 1.0 - dot(q.xy, q.xy)))); }
      void main(){
        vec4 c = texture2D(t, vUv), m = texture2D(g, vUv);
        if (m.w == 0.0) { gl_FragColor = c; return; }
        vec3 n = face(m);
        float outer = 0.0, inner = 0.0, soft_ = 0.0, gap = 1.2 + 4.0 * wide * px.z;
        for (int i = 0; i < 4; i++) {
          vec2 d = i == 0 ? vec2(1.0, 0.0) : i == 1 ? vec2(0.0, 1.0) : i == 2 ? vec2(0.707) : vec2(0.707, -0.707);
          vec2 o = d * px.xy;
          vec4 a = texture2D(g, vUv - o * wide), b = texture2D(g, vUv + o * wide);
          if (a.w == 0.0 || b.w == 0.0) outer = 1.0;
          else outer = max(outer, 0.85 * smoothstep(gap, gap * 1.4, a.w + b.w - 2.0 * m.w));
          float bend[2];
          for (int k = 0; k < 2; k++) {
            vec4 q = texture2D(g, vUv + o * wide * (k == 0 ? -0.36 : 0.36));
            bend[k] = -1.0;
            // the nearer of two parts carries the line between them
            if (q.w == 0.0 || q.w < m.w - gap) continue;
            bool ribs = q.z < 0.0 && m.z < 0.0;
            if (abs(abs(q.z) - abs(m.z)) > 0.5) inner = max(inner, 0.62);
            else if (!ribs) { bend[k] = 1.0 - dot(n, face(q)); inner = max(inner, 0.72 * smoothstep(0.1, 0.2, bend[k])); }
          }
          // where a flat face starts to round off
          if (bend[0] >= 0.0 && bend[1] >= 0.0) soft_ = max(soft_, step(min(bend[0], bend[1]), 2e-5) * smoothstep(0.0004, 0.002, max(bend[0], bend[1])));
        }
        c.rgb = mix(c.rgb, vec3(0.9), max(outer, max(inner, soft_ * 0.22)));
        gl_FragColor = c; }`,
  })
  const finish = new ShaderMaterial({
    uniforms: { t: { value: big.texture }, px: { value: new Vector3() } }, vertexShader: FS, depthTest: false, depthWrite: false, blending: NoBlending,
    // averages the enlarged drawing down; only the brightest reflections are rolled off
    fragmentShader: `uniform sampler2D t; uniform vec3 px; varying vec2 vUv;
      void main(){
        vec4 c = vec4(0.0); int k = int(px.z);
        for (int i = 0; i < 9; i++) { if (i >= k * k) break; vec2 q = vec2(float(i % k), float(i / k)) - 0.5 * float(k - 1); vec4 s = texture2D(t, vUv + q * px.xy); s.rgb = max(s.rgb, 0.0); s.rgb = mix(s.rgb, 0.7 + 0.3 * (1.0 - exp(-(s.rgb - 0.7) / 0.3)), step(0.7, s.rgb)); c += s; }
        c /= float(k * k);
        float a = clamp(c.a, 0.0, 1.0); vec3 l = c.rgb / max(a, 1e-4);
        vec3 g = mix(l * 12.92, 1.055 * pow(max(l, 1e-5), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, l)); gl_FragColor = vec4(g * a, a); }`,
  })
  const quad = new Mesh(new PlaneGeometry(2, 2), lines)
  quad.frustumCulled = false
  return { r, s, colour, shape, big, outline, lines, finish, quad, flat: new OrthographicCamera(-1, 1, 1, -1, 0, 1), cam: new OrthographicCamera(-1, 1, 1, -1, 0, 1) }
}

let studio: ReturnType<typeof makeStudio> | null = null

/** points to frame: enough of the model's outer shape to fit it exactly */
function hull(model: Object3D): Vector3[] {
  const got = model.userData.hull as Vector3[] | undefined
  if (got != null) return got
  const N = 98, dirs = new Float64Array(N * 3), far = new Float64Array(N).fill(-Infinity), best = new Float64Array(N * 3)
  for (let i = 0; i < N; i++) { const y = 1 - 2 * (i + 0.5) / N, q = Math.sqrt(1 - y * y), a = i * 2.39996; dirs.set([Math.cos(a) * q, y, Math.sin(a) * q], i * 3) }
  model.updateWorldMatrix(true, true)
  model.traverse(o => {
    if (!(o instanceof Mesh)) return
    const p = (o.geometry.getAttribute('position') as BufferAttribute), a = p.array, m = o.matrixWorld.elements, skip = Math.max(1, Math.floor(p.count / 600)) * 3
    for (let i = 0; i < a.length; i += skip) {
      const X = a[i], Y = a[i + 1], Z = a[i + 2]
      const x = m[0] * X + m[4] * Y + m[8] * Z + m[12], y = m[1] * X + m[5] * Y + m[9] * Z + m[13], z = m[2] * X + m[6] * Y + m[10] * Z + m[14]
      for (let k = 0, j = 0; k < N; k++, j += 3) {
        const d = x * dirs[j] + y * dirs[j + 1] + z * dirs[j + 2]
        if (d > far[k]) { far[k] = d; best[j] = x; best[j + 1] = y; best[j + 2] = z }
      }
    }
  })
  return model.userData.hull = Array.from(far, (_, k) => new Vector3().fromArray(best, k * 3))
}

/** how far a model reaches to each side as seen from here (for a single picture: `hull` is worth its time when it turns) */
function reach(model: Object3D, right: Vector3, up: Vector3): [number, number, number, number] {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  model.updateWorldMatrix(true, true)
  model.traverse(o => {
    if (!(o instanceof Mesh)) return
    const p = (o.geometry.getAttribute('position') as BufferAttribute), a = p.array, m = o.matrixWorld.elements, skip = Math.max(1, Math.floor(p.count / 600)) * 3
    const row = (v: Vector3): number[] => [0, 4, 8, 12].map(c => m[c] * v.x + m[c + 1] * v.y + m[c + 2] * v.z)
    const [ax, bx, cx, dx] = row(right), [ay, by, cy, dy] = row(up)
    for (let i = 0; i < a.length; i += skip) {
      const x = ax * a[i] + bx * a[i + 1] + cx * a[i + 2] + dx, y = ay * a[i] + by * a[i + 1] + cy * a[i + 2] + dy
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  })
  return [x0, x1, y0, y1]
}

export interface GearView { yaw: number; pitch: number; zoom?: number }

/** draws a centred model (millimetres, front along +Z) into a 2D canvas, w × h pixels */
export function drawGear(model: Object3D, out: CanvasRenderingContext2D, w: number, h: number, view: GearView, once = false): void {
  const { r, s, colour, shape, big, outline, lines, finish, quad, flat, cam } = studio ??= makeStudio()
  const { yaw, pitch, zoom = 1 } = view
  // no perspective: frame what is seen from here
  const dir = new Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
  cam.position.copy(dir).multiplyScalar(4000)
  cam.up.set(0, 1, 0)
  cam.lookAt(0, 0, 0)
  const right = new Vector3().setFromMatrixColumn(cam.matrix.compose(cam.position, cam.quaternion, cam.scale), 0), up = new Vector3().setFromMatrixColumn(cam.matrix, 1)
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  if (once) [x0, x1, y0, y1] = reach(model, right, up)
  else for (const p of hull(model)) {
    const x = p.dot(right), y = p.dot(up)
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
  }
  const half = Math.max((x1 - x0) / 2 / (w / h), (y1 - y0) / 2) / 0.9 / zoom
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2
  cam.left = cx - half * w / h; cam.right = cx + half * w / h; cam.top = cy + half; cam.bottom = cy - half
  cam.near = 100; cam.far = 8000
  cam.updateProjectionMatrix()

  // drawn at two or three times the size, then averaged down
  const k = h > 900 ? 2 : 3, W = w * k, H = h * k
  if (colour.width !== W || colour.height !== H) { colour.setSize(W, H); shape.setSize(W, H); big.setSize(W, H) }
  if (r.domElement.width !== w || r.domElement.height !== h) r.setSize(w, h, false)
  s.add(model)
  const pass = (target: WebGLRenderTarget | null, scene: Object3D, camera: OrthographicCamera): void => { r.setRenderTarget(target); r.clear(); r.render(scene, camera) }
  pass(colour, s, cam)
  // lines come from the solid parts only
  const hidden: Object3D[] = []
  model.traverse(o => { if (o instanceof Mesh && (o.material as Material).transparent && o.visible) { o.visible = false; hidden.push(o) } })
  outline.clippingPlanes = (model.userData.clip as typeof outline.clippingPlanes) ?? null
  s.overrideMaterial = outline
  pass(shape, s, cam)
  s.overrideMaterial = null
  hidden.forEach(o => { o.visible = true })
  s.remove(model)
  ;(lines.uniforms.px.value as Vector3).set(1 / W, 1 / H, 2 * half / H)
  lines.uniforms.wide.value = k * Math.max(1.15, Math.min(3, h / 330))
  ;(finish.uniforms.px.value as Vector3).set(1 / W, 1 / H, k)
  quad.material = lines
  pass(big, quad, flat)
  quad.material = finish
  pass(null, quad, flat)
  out.clearRect(0, 0, w, h)
  out.drawImage(r.domElement, 0, 0, w, h)
}

/** a picture of a centred model, with a transparent background */
export function photograph(model: Object3D, w: number, h: number, yaw: number, pitch: number): HTMLCanvasElement {
  const cv = document.createElement('canvas')
  cv.width = w
  cv.height = h
  drawGear(model, cv.getContext('2d')!, w, h, { yaw, pitch }, true)
  disposeModel(model)
  return cv
}
