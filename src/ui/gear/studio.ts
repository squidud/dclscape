// The photo studio the 3D models stand in: softboxes for reflections, and pictures
// built up from many renders with the lamp moved a little each time, which gives
// soft shadows, dark creases and smooth edges.

import {
  AddEquation, BackSide, Box3, BoxGeometry, Color, CustomBlending, DirectionalLight, FloatType, Group, HalfFloatType, Mesh, MeshBasicMaterial, OneFactor, OrthographicCamera,
  PCFShadowMap, PerspectiveCamera, PlaneGeometry, PMREMGenerator, Scene, ShaderMaterial, ShadowMaterial, Vector3, WebGLRenderer, WebGLRenderTarget, type Material, type Object3D, type Texture,
} from 'three'

/** what the models reflect: a dark room with a large overhead softbox and two strips */
export function studioEnvironment(renderer: WebGLRenderer): Texture {
  const s = new Scene()
  const room = new Mesh(new BoxGeometry(20, 12, 20), new MeshBasicMaterial({ color: new Color(0.1, 0.105, 0.115), side: BackSide }))
  s.add(room)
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
  const floor = new Mesh(new PlaneGeometry(20, 20), new MeshBasicMaterial({ color: new Color(0.05, 0.05, 0.055) }))
  floor.rotation.x = -Math.PI / 2
  floor.position.y = -3.5
  s.add(floor)
  const pm = new PMREMGenerator(renderer)
  const t = pm.fromScene(s, 0.015, 0.1, 60).texture
  pm.dispose()
  s.traverse(o => { if (o instanceof Mesh) { o.geometry.dispose(); (o.material as Material).dispose() } })
  return t
}

export function disposeModel(o: Object3D): void {
  o.traverse(c => {
    if (!(c instanceof Mesh)) return
    c.geometry.dispose()
    ;(c.material as Material).dispose()
  })
}

/** centres a model on the floor and scales its largest side to 1 */
export function standModel(model: Object3D): { holder: Group; size: Vector3; scale: number } {
  const b = new Box3().setFromObject(model)
  const size = b.getSize(new Vector3()), c = b.getCenter(new Vector3())
  const scale = 1 / Math.max(size.x, size.y, size.z)
  const holder = new Group()
  model.position.sub(new Vector3(c.x, b.min.y, c.z))
  holder.add(model)
  holder.scale.setScalar(scale)
  return { holder, size: size.multiplyScalar(scale), scale }
}

const FS = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }'
const LIGHTS = 40

let studio: { r: WebGLRenderer; s: Scene; key: DirectionalLight; floor: Mesh; env: Texture } | null = null
function getStudio(): NonNullable<typeof studio> {
  if (studio == null) {
    const r = new WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: true })
    r.shadowMap.enabled = true
    r.shadowMap.type = PCFShadowMap
    r.setPixelRatio(1)
    const s = new Scene()
    const env = studioEnvironment(r)
    s.environment = env
    const key = new DirectionalLight('#ffffff', 1)
    key.castShadow = true
    key.shadow.mapSize.set(1024, 1024)
    key.shadow.bias = -0.0008
    key.shadow.normalBias = 0.004
    Object.assign(key.shadow.camera, { left: -1.1, right: 1.1, top: 1.1, bottom: -1.1, near: 0.5, far: 9 })
    s.add(key, key.target)
    const floor = new Mesh(new PlaneGeometry(12, 12), new ShadowMaterial({ opacity: 0.62 }))
    floor.rotation.x = -Math.PI / 2
    floor.receiveShadow = true
    s.add(floor)
    studio = { r, s, key, floor, env }
  }
  return studio
}

/**
 * Photographs a model. yaw/pitch: where the camera stands; dist: 1 = just fits.
 * Returns a PNG with a transparent background and the model's shadow on the floor.
 */
export function photograph(model: Object3D, w: number, h: number, yaw: number, pitch: number, dist = 1): string {
  const { r, s, key } = getStudio()
  const { holder, size } = standModel(model)
  s.add(holder)
  r.setSize(w, h, false)
  const cam = new PerspectiveCamera(13, w / h, 0.05, 50)
  const mid = new Vector3(0, size.y / 2, 0)
  key.target.position.copy(mid)
  // fit: project the box corners and step back until all are inside
  const dir = new Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
  let d = 4
  const corner = new Vector3()
  const aim = mid.clone()
  for (let it = 0; it < 10; it++) {
    cam.position.copy(aim).addScaledVector(dir, d)
    cam.lookAt(aim)
    cam.updateMatrixWorld()
    let x0 = 9, x1 = -9, y0 = 9, y1 = -9
    for (let i = 0; i < 8; i++) {
      corner.set((i & 1 ? 1 : -1) * size.x / 2, i & 2 ? size.y : 0, (i & 4 ? 1 : -1) * size.z / 2).project(cam)
      x0 = Math.min(x0, corner.x); x1 = Math.max(x1, corner.x); y0 = Math.min(y0, corner.y); y1 = Math.max(y1, corner.y)
    }
    // recentre, then step in or out
    const t = Math.tan(cam.fov * Math.PI / 360) * d
    aim.addScaledVector(new Vector3(1, 0, 0).applyQuaternion(cam.quaternion), (x0 + x1) / 2 * t * cam.aspect).addScaledVector(new Vector3(0, 1, 0).applyQuaternion(cam.quaternion), (y0 + y1) / 2 * t)
    d *= Math.max((x1 - x0) / 2, (y1 - y0) / 2) / 0.88
  }
  d *= dist
  cam.position.copy(aim).addScaledVector(dir, d)
  cam.lookAt(aim)

  const one = new WebGLRenderTarget(w, h, { type: HalfFloatType, samples: 4 })
  const sum = new WebGLRenderTarget(w, h, { type: FloatType, depthBuffer: false })
  const flat = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
  const add = new ShaderMaterial({ uniforms: { t: { value: one.texture } }, vertexShader: FS, fragmentShader: 'uniform sampler2D t; varying vec2 vUv; void main(){ gl_FragColor = min(texture2D(t, vUv), vec4(24.0)); }', blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor, depthTest: false, depthWrite: false })
  const quad = new Mesh(new PlaneGeometry(2, 2), add)
  quad.frustumCulled = false
  r.autoClear = false
  r.setClearColor(0x000000, 0)
  r.setRenderTarget(sum)
  r.clear()
  const right = new Vector3(1, 0, 0).applyQuaternion(cam.quaternion)
  const front = dir.clone().setY(0).normalize()
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < LIGHTS; i++) {
    const u = (i + 0.5) / LIGHTS
    const p = key.position
    if (i % 2 === 0) {
      // the key softbox: up, camera left, spread over about 35 degrees
      const a = i * golden, q = Math.sqrt(u) * 0.62
      p.copy(mid).addScaledVector(right, -1.7 + Math.cos(a) * q * 1.6).addScaledVector(front, 1.5 + Math.sin(a) * q).add(new Vector3(0, 2.7 + Math.sin(a) * q * 1.4, 0))
      key.intensity = 4.3
      key.color.set('#fff6ea')
    } else {
      // the rest of the room, from everywhere above
      const a = i * golden, y = 0.18 + 0.82 * u, q = Math.sqrt(1 - y * y)
      p.set(Math.cos(a) * q, y, Math.sin(a) * q).multiplyScalar(3.5).add(mid)
      key.intensity = 2.1
      key.color.set('#eaf1ff')
    }
    cam.setViewOffset(w, h, ((i * 0.7548776662) % 1) - 0.5, ((i * 0.5698402909) % 1) - 0.5, w, h)
    r.setRenderTarget(one)
    r.clear()
    r.render(s, cam)
    r.setRenderTarget(sum)
    r.render(quad, flat)
  }
  quad.material = new ShaderMaterial({
    uniforms: { t: { value: sum.texture }, n: { value: 1 / LIGHTS } }, vertexShader: FS, depthTest: false, depthWrite: false, transparent: false,
    fragmentShader: `uniform sampler2D t; uniform float n; varying vec2 vUv;
      vec3 tone(vec3 x){ x *= 1.05; return clamp((x * (2.2 * x + 0.05)) / (x * (2.1 * x + 0.62) + 0.13), 0.0, 1.0); }
      void main(){ vec4 c = texture2D(t, vUv) * n; float a = clamp(c.a, 0.0, 1.0); vec3 l = tone(c.rgb / max(a, 1e-4));
        vec3 g = mix(l * 12.92, 1.055 * pow(max(l, 1e-5), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, l)); gl_FragColor = vec4(g * a, a); }`,
  })
  r.setRenderTarget(null)
  r.clear()
  r.render(quad, flat)
  const url = r.domElement.toDataURL('image/png')
  ;(quad.material as Material).dispose()
  add.dispose()
  quad.geometry.dispose()
  one.dispose()
  sum.dispose()
  s.remove(holder)
  disposeModel(holder)
  return url
}
