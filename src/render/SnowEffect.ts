// Fallen snow on the 3D tiles: whitens the tiles' own colours (albedo) before
// the aerial perspective lights them, so snow takes the scene's sun, sky,
// shadows and haze like any other surface.
//
// - Where: upward-facing surfaces. Deeper snow also holds on steeper slopes;
//   walls stay bare.
// - Breakup: world-anchored noise at two scales (drift patches and small
//   bare spots), so coverage thins out at the edges rather than as a hard
//   slope cut-off. A light dusting lets the surface show through.
// - Not on: mapped roads (plowed; wet and a little darker instead), open
//   water (the live-water mask), traffic and other non-tile objects (the
//   lighting mask). Tree canopy holds about half.
// - The photo's own shading is kept in part, so roofs keep their form and
//   the snow doesn't read as paint.

import { BlendFunction, Effect, EffectAttribute } from 'postprocessing'
import { Matrix3, Matrix4, Uniform, Vector3, Vector4, type Camera, type Texture } from 'three'
import { enu, geoToECEF } from '../lib/geo'

const frag = /* glsl */ `
uniform sampler2D normalBuffer;
uniform sampler2D litMask;    // takram lighting mask: tiles vs. pre-lit objects
uniform float litMaskTiles;   // the mask value that marks tiles (0 or 1)
uniform sampler2D waterMask;
uniform sampler2D roadMask;   // street map frame
uniform sampler2D groundMap;  // street map frame: ground height
uniform float groundOn;
uniform float groundZ;
uniform vec4 mapRect;         // z: half size, w: has map
uniform mat4 projInv;
uniform mat3 viewToEnuW;      // world-anchored frame (fixed 0.1° cell): noise
uniform vec3 camEnuW;
uniform mat3 viewToEnuM;      // street map frame
uniform vec3 camEnuM;
uniform float amount;         // 0 none, 1 deep
uniform float pxAngle;

// whole-number hash of a cell: the same in the viewport and the render engine (sin() of large numbers was not)
float sHash(vec2 p) { uvec2 q = uvec2(ivec2(floor(p + 0.5))) * uvec2(1597334673u, 3812015801u); return float((q.x ^ q.y) * 1597334673u) * 2.3283064e-10; }
float sNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sHash(i), sHash(i + vec2(1.0, 0.0)), u.x), mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), u.x), u.y) * 2.0 - 1.0;
}

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  outputColor = inputColor;
  if (amount <= 0.0 || depth >= 0.9999999) return;
  vec3 nRaw = texture(normalBuffer, uv).xyz;
  if (nRaw == vec3(0.0)) return;
  float tiles = 1.0 - abs(texture(litMask, uv).r - litMaskTiles);
  if (abs(inputColor.a - 0.25) < 0.02) tiles = 0.0; // vehicles (GroundTraffic.tsx MARK_LIT)
  if (tiles < 0.01) return;
  vec4 vp = projInv * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec3 viewPos = vp.xyz / vp.w;
  float dist = length(viewPos);
  float up = normalize(viewToEnuW * (nRaw * 2.0 - 1.0)).z;
  vec3 pW = camEnuW + viewToEnuW * viewPos;
  float a = amount;

  // slope: flat roofs and ground first; deep snow holds on steeper slopes
  float slope = smoothstep(mix(0.9, 0.5, a), mix(0.98, 0.78, a), up);
  // breakup, faded to its mean once a cell is smaller than a few pixels
  float foot = dist * pxAngle;
  float n = 0.65 * sNoise(pW.xy / 21.0 + 3.1) + 0.35 * sNoise(pW.xy / 3.2) * (1.0 - smoothstep(0.6, 2.0, foot / 3.2));
  // how much of a flat surface is covered: patchy at a dusting (~half at
  // 15%), complete from about half the slider
  float patches = smoothstep(0.0, 0.35, a * 1.1 + n * 0.3 - 0.15);
  float cover = slope * patches;

  vec3 albedo = inputColor.rgb;
  float lum = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
  // canopy holds about half; open water none
  float leafy = step(albedo.r * 1.12, albedo.g) * step(albedo.b, albedo.g);
  cover *= 1.0 - 0.5 * leafy;
  cover *= 1.0 - texture(waterMask, uv).r;

  // mapped roads: plowed (only at street level: not roofs beside the road)
  float road = 0.0;
  if (mapRect.w > 0.5) {
    vec3 pM = camEnuM + viewToEnuM * viewPos;
    vec2 mUv = pM.xy / (2.0 * mapRect.z) + 0.5;
    if (mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0) {
      float gZ = groundOn > 0.5 ? texture(groundMap, mUv).r : groundZ;
      road = texture(roadMask, mUv).r * (1.0 - smoothstep(4.0, 8.0, pM.z - gZ));
    }
  }
  cover *= 1.0 - 0.95 * road;
  cover *= tiles;

  // a dusting lets the surface show through; deeper snow is opaque
  float opacity = mix(0.45, 1.0, smoothstep(0.05, 0.45, a));
  // keep part of the photo's shading (baked shadows, roof form)
  float shade = clamp(0.84 + 0.6 * lum, 0.84, 1.03);
  vec3 snow = vec3(0.84, 0.87, 0.92) * shade;
  vec3 c = mix(albedo, snow, cover * opacity);
  // plowed roads are wet: darker
  c *= 1.0 - 0.25 * road * smoothstep(0.0, 0.3, a) * tiles;
  outputColor.rgb = c;
}`

const _rot = new Matrix3()
const _camRot = new Matrix3()
const _o = new Vector3()

export class SnowEffect extends Effect {
  constructor() {
    super('SnowEffect', frag, {
      blendFunction: BlendFunction.SET,
      attributes: EffectAttribute.DEPTH,
      uniforms: new Map<string, Uniform>([
        ['normalBuffer', new Uniform(null)],
        ['litMask', new Uniform(null)],
        ['litMaskTiles', new Uniform(1)],
        ['waterMask', new Uniform(null)],
        ['roadMask', new Uniform(null)],
        ['groundMap', new Uniform(null)],
        ['groundOn', new Uniform(0)],
        ['groundZ', new Uniform(0)],
        ['mapRect', new Uniform(new Vector4())],
        ['projInv', new Uniform(new Matrix4())],
        ['viewToEnuW', new Uniform(new Matrix3())],
        ['camEnuW', new Uniform(new Vector3())],
        ['viewToEnuM', new Uniform(new Matrix3())],
        ['camEnuM', new Uniform(new Vector3())],
        ['amount', new Uniform(0)],
        ['pxAngle', new Uniform(0.001)],
      ]),
    })
  }

  private u<T>(name: string): T { return this.uniforms.get(name)!.value as T }
  private set(name: string, v: unknown): void { this.uniforms.get(name)!.value = v }

  /** `street` is the city-lights effect's uniforms (street map frame, road mask, ground grid), already synced this frame */
  sync(o: {
    camera: Camera & { projectionMatrixInverse: Matrix4; projectionMatrix: Matrix4 }
    height: number; amount: number
    normalBuffer: Texture | null; litMask: Texture | null; waterMask: Texture
    roadMask: Texture; street: Map<string, Uniform>
  }): void {
    const cam = o.camera
    this.set('amount', o.normalBuffer == null ? 0 : Math.max(0, Math.min(1, o.amount)))
    if (o.amount <= 0) return
    this.set('normalBuffer', o.normalBuffer)
    this.set('litMask', o.litMask)
    this.set('waterMask', o.waterMask)
    this.set('roadMask', o.roadMask)
    this.u<Matrix4>('projInv').copy(cam.projectionMatrixInverse)
    this.set('pxAngle', 2 / (cam.projectionMatrix.elements[5] * Math.max(1, o.height)))
    // world-anchored frame for the noise (as the live water does)
    const pos = _o.setFromMatrixPosition(cam.matrixWorld)
    const len = pos.length()
    const lat = Math.asin(pos.z / len) * 180 / Math.PI
    const lon = Math.atan2(pos.y, pos.x) * 180 / Math.PI
    const origin = geoToECEF(Math.round(lon * 10) / 10, Math.round(lat * 10) / 10, 0)
    const { east, north, up } = enu(origin)
    _rot.set(east.x, east.y, east.z, north.x, north.y, north.z, up.x, up.y, up.z)
    _camRot.setFromMatrix4(cam.matrixWorld)
    this.u<Matrix3>('viewToEnuW').copy(_rot).multiply(_camRot)
    this.u<Vector3>('camEnuW').copy(pos).sub(origin).applyMatrix3(_rot)
    // street map frame and ground grid, as the city lights use them
    const s = o.street
    this.u<Matrix3>('viewToEnuM').copy(s.get('viewToEnu')!.value as Matrix3)
    this.u<Vector3>('camEnuM').copy(s.get('camEnu')!.value as Vector3)
    this.u<Vector4>('mapRect').copy(s.get('mapRect')!.value as Vector4)
    this.set('groundMap', s.get('groundMap')!.value)
    this.set('groundOn', s.get('groundOn')!.value)
    this.set('groundZ', s.get('groundZ')!.value)
  }
}
