// What the vehicles' lamps throw on the road: low beams ahead of cars and trains, tail and
// brake lights behind them. The lamps themselves are drawn elsewhere (lens meshes and
// points of light, GroundTraffic.tsx / SkyTrafficPass.ts).
//
// Every vehicle with its lights on draws a box around the space its lamps reach. Each pixel
// in it finds the surface there from the depth, and adds the light that lands on it:
//   radiance = albedo * E / pi, with E = I(angle) * cos / r^2 from a low beam's intensities.
// The albedo is the map's own colour (UnlitCopyPass), so markings and kerbs show in the light.
// Same as fs_beam in native/engine/src/traffic.wgsl.

import { Pass } from 'postprocessing'
import {
  AddEquation, BackSide, BasicDepthPacking, BoxGeometry, Camera, CustomBlending, InstancedBufferAttribute, InstancedMesh, Matrix4, OneFactor, PerspectiveCamera,
  Scene, ShaderMaterial, Texture, Uniform, Vector2, WebGLRenderTarget, WebGLRenderer, ZeroFactor, type DepthPackingStrategies,
} from 'three'

export const MAX_BEAMS = 15000 // every car and railcar GroundTraffic can place

/** Filled every frame by GroundTraffic. */
export const headlights = {
  n: 0,
  /** vehicle (x right, y up, -z ahead) -> the road network's local frame */
  matrix: new Float32Array(MAX_BEAMS * 16),
  /** half the distance between the lamps, their height, half the vehicle's length, how far the beam reaches (m) */
  lamp: new Float32Array(MAX_BEAMS * 4),
  /** headlamps (1 = a car's low beam), tail lamps (cd each) */
  light: new Float32Array(MAX_BEAMS * 4),
  toWorld: new Matrix4(),
  /** extinction of the air (1/m) */
  beta: 0,
  cdUnits: 1,
}
export function addBeam(m: Matrix4, half: number, height: number, halfLen: number, reach: number, head: number, tail: number): void {
  const h = headlights
  if (h.n >= MAX_BEAMS) return
  m.toArray(h.matrix, h.n * 16)
  h.lamp.set([half, height, halfLen, reach], h.n * 4)
  h.light.set([head, tail, 0, 0], h.n * 4)
  h.n++
}

/** a unit cube: the shader stretches it over the space the lamps reach */
export const beamBox = new BoxGeometry(1, 1, 1)

const vert = /* glsl */ `
attribute vec4 lamp;
attribute vec4 light;
flat varying vec4 vLamp;
flat varying vec4 vLight;
flat varying vec3 vCam;
flat varying mat3 vFromView;
varying vec3 vP;
varying float vViewZ;
void main() {
  mat4 mv = modelViewMatrix * instanceMatrix;
  vec3 p = vec3(position.x * 24.0, position.y * 8.0, mix(-lamp.z - lamp.w, lamp.z + 7.0 * step(0.01, light.y), position.z + 0.5));
  vec4 v = mv * vec4(p, 1.0);
  vFromView = transpose(mat3(mv));
  vCam = -(vFromView * mv[3].xyz);
  vLamp = lamp; vLight = light; vP = p; vViewZ = v.z;
  gl_Position = projectionMatrix * v;
}
`
const frag = /* glsl */ `
#include <packing>
uniform sampler2D depthBuffer;
uniform sampler2D normalBuffer;
uniform sampler2D albedoBuffer;
uniform vec2 resolution;
uniform float cameraNear;
uniform float cameraFar;
uniform float beta;
uniform float cdUnits;
flat varying vec4 vLamp;
flat varying vec4 vLight;
flat varying vec3 vCam;
flat varying mat3 vFromView;
varying vec3 vP;
varying float vViewZ;

// One low-beam headlamp (cd) by the angle to the side and up (rad): a hot spot just under the
// cut-off, 0.6 degrees below level, a wide spread that lights the road at the bumper, and a
// little stray light above.
float lowBeam(float h, float v) {
  float below = 1.0 / (1.0 + exp((v + 0.01) / 0.004));
  float u = max(-v - 0.01, 0.0);
  return (18000.0 * exp(-h * h / 0.045 - u / 0.06) + 2500.0 * exp(-h * h / 0.3 - u / 0.22)) * below + 120.0 * exp(-h * h / 0.5 - abs(v) / 0.3);
}

void main() {
  vec2 uv = gl_FragCoord.xy / resolution;
  float d = texture2D(depthBuffer, uv).r;
  if (d >= 0.9999999) discard;
  vec4 albedo = texture2D(albedoBuffer, uv);
  if (abs(albedo.a - 0.25) < 0.02) discard; // a vehicle: finished light, not a colour
  // the surface behind this pixel, in the vehicle's own frame (metres)
  float viewZ = perspectiveDepthToViewZ(d, cameraNear, cameraFar);
  vec3 p = vCam + (vP - vCam) * (viewZ / vViewZ);
  float ahead = -p.z - vLamp.z, behind = p.z - vLamp.z;
  if (abs(p.x) > 12.0 || abs(p.y) > 4.0 || (ahead < 0.02 && behind < 0.02) || ahead > vLamp.w || behind > 7.0) discard;
  vec3 nRaw = texture2D(normalBuffer, uv).xyz;
  vec3 n = nRaw == vec3(0.0) ? vec3(0.0, 1.0, 0.0) : normalize(vFromView * (nRaw * 2.0 - 1.0));
  // The mapped road is lumpy by a few decimetres and the beam grazes it: taken as it is, the
  // light broke into patches. Ground near the vehicle's own level counts as flat.
  float ground = smoothstep(0.7, 0.9, n.y);
  float slack = 0.5 + 0.04 * max(ahead, 0.0);
  float y = mix(p.y, sign(p.y) * max(abs(p.y) - slack, 0.0), ground);
  vec3 E = vec3(0.0);
  for (int i = 0; i < 2; i++) {
    float x = p.x - (i == 0 ? -vLamp.x : vLamp.x);
    if (ahead > 0.02 && vLight.x > 0.0) {
      vec3 to = vec3(x, y - vLamp.y, -ahead);
      float r2 = max(dot(to, to), 0.2), r = sqrt(r2);
      float c = mix(max(-dot(n, to), 0.0), max(-to.y, 0.0), ground) / r;
      E += vec3(1.0, 0.93, 0.84) * (vLight.x * lowBeam(atan(x, ahead), atan(to.y, length(to.xz))) * c / r2 * (1.0 - smoothstep(0.7 * vLamp.w, vLamp.w, ahead)));
    } else if (behind > 0.02 && vLight.y > 0.0) {
      vec3 to = vec3(x, y - vLamp.y - 0.2, behind);
      float r2 = max(dot(to, to), 0.2), r = sqrt(r2);
      float c = mix(max(-dot(n, to), 0.0), max(-to.y, 0.0), ground) / r;
      E += vec3(4.1, 0.16, 0.04) * (vLight.y * (behind / r) * c / r2 * (1.0 - smoothstep(4.0, 7.0, behind)));
    }
  }
  // the map was photographed by day: road in the shade is blue from the sky, which lamplight isn't
  float grey = dot(albedo.rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 a = mix(albedo.rgb, vec3(grey), clamp(3.0 * (albedo.b - albedo.r) / max(albedo.b, 1e-4), 0.0, 1.0));
  gl_FragColor = vec4(a * E * (cdUnits * exp(-beta * length(p - vCam)) / 3.14159265), 0.0);
}
`

/** Adds the light to the frame, after the street lights and before the water (wet roads mirror it). */
export class HeadlightPass extends Pass {
  viewCamera: Camera
  normalBuffer: Texture | null = null
  albedoBuffer: Texture | null = null
  private material: ShaderMaterial
  private mesh: InstancedMesh
  private lampAttr = new InstancedBufferAttribute(headlights.lamp, 4)
  private lightAttr = new InstancedBufferAttribute(headlights.light, 4)
  private space = new Scene()

  constructor(camera: Camera) {
    super('HeadlightPass')
    this.viewCamera = camera
    this.needsDepthTexture = true
    this.needsSwap = false
    this.material = new ShaderMaterial({
      vertexShader: vert, fragmentShader: frag,
      uniforms: {
        depthBuffer: new Uniform(null), normalBuffer: new Uniform(null), albedoBuffer: new Uniform(null), resolution: new Uniform(new Vector2(1, 1)),
        cameraNear: new Uniform(1), cameraFar: new Uniform(1e7), beta: new Uniform(0), cdUnits: new Uniform(1),
      },
      // the far sides, so it works with the camera inside a box too
      side: BackSide, depthTest: false, depthWrite: false, transparent: true,
      blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor, blendSrcAlpha: ZeroFactor, blendDstAlpha: OneFactor,
    })
    const geo = beamBox.clone()
    geo.setAttribute('lamp', this.lampAttr)
    geo.setAttribute('light', this.lightAttr)
    this.mesh = new InstancedMesh(geo, this.material, 1)
    this.mesh.instanceMatrix = new InstancedBufferAttribute(headlights.matrix, 16)
    this.mesh.frustumCulled = false
    this.mesh.matrixAutoUpdate = false
    this.space.add(this.mesh)
  }

  override setDepthTexture(depthTexture: Texture, _packing: DepthPackingStrategies = BasicDepthPacking): void {
    this.material.uniforms.depthBuffer.value = depthTexture
  }

  override setSize(width: number, height: number): void {
    ;(this.material.uniforms.resolution.value as Vector2).set(width, height)
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    const h = headlights, cam = this.viewCamera as PerspectiveCamera, u = this.material.uniforms
    if (h.n === 0 || this.normalBuffer == null || this.albedoBuffer == null) return
    u.normalBuffer.value = this.normalBuffer
    u.albedoBuffer.value = this.albedoBuffer
    u.cameraNear.value = cam.near
    u.cameraFar.value = cam.far
    u.beta.value = h.beta
    u.cdUnits.value = h.cdUnits
    this.mesh.matrix.copy(h.toWorld)
    this.mesh.matrixWorldNeedsUpdate = true
    this.mesh.count = h.n
    for (const a of [this.mesh.instanceMatrix, this.lampAttr, this.lightAttr]) {
      a.clearUpdateRanges()
      a.addUpdateRange(0, h.n * a.itemSize)
      a.needsUpdate = true
    }
    const ac = renderer.autoClear
    renderer.autoClear = false
    renderer.setRenderTarget(inputBuffer)
    renderer.render(this.space, cam)
    renderer.autoClear = ac
  }

  override dispose(): void {
    super.dispose()
    this.material.dispose()
    this.mesh.geometry.dispose()
    this.mesh.dispose()
  }
}
