// Volumetric precipitation: real 3D rain drops / snow flakes in a box that
// travels with the camera (wrapped, so the field is infinite and seamless).
//
//  - Drops fall at their terminal velocity (rain ≈ 6.5 m/s, snow ≈ 1 m/s)
//    and are carried by the wind.
//  - Each particle is drawn as a streak from where it was at shutter-open to
//    where it is at shutter-close *relative to the moving camera*, so the
//    streak length and direction come from the real shutter time and from
//    flying through the rain (no fake screen overlay).
//  - Width = max(projected drop size, lens circle of confusion at that
//    distance); intensity is energy-conserving, so out-of-focus drops near
//    the lens turn into faint, large blurs as they do on a real camera.
//  - Particles are depth-tested against the scene depth (buildings occlude
//    rain behind them) and lit by the surrounding radiance.
//  - Beyond the particle boxes (~50 m), rain is a world-anchored volume out
//    to 4 km: denser in shafts that drift and lean with the wind (rain from
//    the cloud base takes minutes to fall), with falling sheets that resolve
//    up close. It parallaxes with the camera, unlike a flat haze.

import { Pass } from 'postprocessing'
import {
  BasicDepthPacking,
  CustomBlending,
  AddEquation,
  OneFactor,
  OneMinusSrcAlphaFactor,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Matrix3,
  Matrix4,
  Mesh,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Uniform,
  Vector2,
  Vector3,
  type Camera,
  type DepthPackingStrategies,
  type PerspectiveCamera,
  type Texture,
  type WebGLRenderTarget,
  type WebGLRenderer,
} from 'three'

const COUNT = 60000

const vert = /* glsl */ `
#include <packing>
attribute vec4 seed; // xyz position in box (0..1), w random
uniform vec3 boxSize;
uniform vec3 layerOffset;
uniform float downpour;
uniform vec3 camLocal;      // camera position in the anchored ENU frame (m)
uniform vec3 fallVel;       // particle velocity, ENU m/s
uniform vec3 camVel;        // camera velocity, ENU m/s
uniform float time;
uniform vec2 run;           // how far the wind has carried them by then (m)
uniform float shutter;      // seconds
uniform mat3 enuToView;
uniform mat4 projMat;
uniform vec2 resolution;
uniform float density;      // 0..1 fraction of particles alive
uniform float dropSize;     // m
uniform float cocK;         // CoC px = cocK * |1/focus - 1/z|
uniform float focusDist;
uniform float isSnow;
uniform float represent;   // real drops each drawn particle stands for
uniform vec3 innerHalf;    // snow: half size of the next box in (m); this layer draws the shell outside it
varying vec2 vLocal;
varying float vAlpha;
varying float vDepth;
varying float vRound;
float hash(float n) { return fract(sin(n) * 43758.5453); }
void main() {
  if (seed.w > density) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  // Snow: every flake differs. Sizes follow an exponential spectrum (many
  // small flakes, few big aggregates); fall speeds spread around ~1 m/s;
  // each flake rocks and spirals as it falls (a few cm to ~20 cm at about
  // 0.3-1 Hz) on top of a slow sway in the eddies.
  vec3 wob = vec3(0.0), wobVel = vec3(0.0);
  float sizeK = 1.0, sp = 1.0;
  if (isSnow > 0.5) {
    float r1 = hash(seed.w * 91.7 + seed.x * 13.1);
    float r2 = hash(seed.y * 47.3 + seed.w * 5.9);
    float r3 = hash(seed.z * 71.9 + seed.x * 3.3);
    float ph = seed.w * 61.0;
    sizeK = clamp(-log(max(r1, 1e-3)), 0.25, 3.0);
    sp = mix(0.65, 1.35, r2);
    float om = mix(2.0, 6.0, r3);
    float rr = mix(0.04, 0.16, r2) * sqrt(sizeK);
    wob = vec3(cos(om * time + ph), sin(om * time + ph), 0.0) * rr
        + vec3(sin(time * 0.9 + ph), cos(time * 0.7 + ph * 1.3), 0.0) * 0.25;
    wobVel = vec3(-sin(om * time + ph), cos(om * time + ph), 0.0) * rr * om
        + vec3(cos(time * 0.9 + ph) * 0.9, -sin(time * 0.7 + ph * 1.3) * 0.7, 0.0) * 0.25;
  }
  vec3 fv = vec3(fallVel.xy, fallVel.z * sp);
  vec3 p = (seed.xyz + layerOffset) * boxSize + vec3(run, fv.z * time) + wob - camLocal;
  // wrap into the box centred on the camera
  p = mod(p + boxSize * 0.5, boxSize) - boxSize * 0.5;
  // snow layers are shells: skip the part an inner layer already draws
  // (cross-faded over the same band the inner layer fades out in)
  float shell = 1.0;
  if (innerHalf.x > 0.0) {
    shell = smoothstep(0.7, 1.0, length(p / innerHalf));
    if (shell <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  }
  // streak: where it was relative to the camera when the shutter opened
  vec3 rel = fv + wobVel - camVel;
  vec3 a = p;
  vec3 b = p - rel * shutter;
  vec3 va = enuToView * a;
  vec3 vb = enuToView * b;
  float near = 0.3;
  if (va.z > -near && vb.z > -near) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  if (va.z > -near) va = mix(vb, va, (vb.z + near) / (vb.z - va.z));
  if (vb.z > -near) vb = mix(va, vb, (va.z + near) / (va.z - vb.z));
  vec4 ca = projMat * vec4(va, 1.0);
  vec4 cb = projMat * vec4(vb, 1.0);
  vec2 sa = ca.xy / ca.w * 0.5 * resolution;
  vec2 sb = cb.xy / cb.w * 0.5 * resolution;
  float z = -0.5 * (va.z + vb.z);
  // projected drop diameter (px) and defocus blur diameter (px)
  float focalPx = projMat[1][1] * resolution.y * 0.5;
  float sizePx = dropSize * sizeK * focalPx / z;
  float coc = cocK * abs(1.0 / focusDist - 1.0 / z);
  // Visibility floor for sub-pixel drops, defined relative to the frame (a
  // fixed fraction of the image height) rather than in pixels — otherwise a
  // drop's share of the image falls with resolution² and rain that reads in
  // the viewport all but vanishes in a 4K render.
  float floorPx = mix(0.45, 0.7, downpour) * resolution.y / 540.0;
  float w = isSnow > 0.5 ? max(max(sizePx, coc), max(1.0, floorPx))
    : max(max(sizePx, 0.85), min(coc * 0.45, max(sizePx, 1.8 * floorPx)));
  vec2 d = sb - sa;
  float len = length(d);
  // At fast shutter speeds the finite drop and its unresolved track still
  // have a narrow elongated footprint. Cap the extra length at subpixel scale.
  vec2 dir = len > 1e-3 ? d / len : vec2(0.0, -1.0);
  if (isSnow < 0.5) {
    float extension = max(0.0, 2.2 * max(0.8, floorPx) - len);
    sb += dir * extension;
    len += extension;
  }
  vec2 nrm = vec2(-dir.y, dir.x);
  // quad: position.x along the streak (-1..1), position.y across
  float u = position.x * 0.5 + 0.5;
  vec2 s = mix(sa, sb, u) + dir * position.x * w * 0.5 + nrm * position.y * w * 0.5;
  float zz = mix(ca.w, cb.w, u);
  gl_Position = vec4(s / (0.5 * resolution) * zz, mix(ca.z, cb.z, u), zz);
  vLocal = vec2(position.x * (len + w) / w, position.y);
  vRound = (len + w) / w;
  vDepth = mix(-va.z, -vb.z, u);
  // energy conservation: the drop's own area spread over the drawn area
  float own = max(sizePx, floorPx);
  // (each particle stands for several real drops: heavy rain has hundreds
  // per m³, far more than can be drawn, and its visibility on camera is the
  // sum of all those faint streaks)
  vAlpha = clamp((own * own) / (w * (len + w)) * (isSnow > 0.5 ? 1.0 : 0.9) * represent, 0.0, 1.0);
  // A raindrop whose motion during the exposure isn't resolved is a few-pixel
  // speck, and a field of bright specks reads as snow, so those are dimmer —
  // but not gone: looking straight down (or flying with the rain) every drop
  // falls along the line of sight, and the rain used to vanish entirely.
  if (isSnow < 0.5) vAlpha *= mix(0.35, 1.0, smoothstep(1.6, 4.0, len / w));
  // distance fade inside the box so the wrap is never visible
  float rad = length(p / (boxSize * 0.5));
  vAlpha *= (1.0 - smoothstep(0.7, 1.0, rad)) * shell;
}
`

const frag = /* glsl */ `
#include <packing>
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
uniform vec2 resolution;
uniform vec3 tint;
uniform float isSnow;
varying vec2 vLocal;
varying float vAlpha;
varying float vDepth;
varying float vRound;
void main() {
  vec2 uv = gl_FragCoord.xy / resolution;
  float d = texture2D(depthBuffer, uv).r;
  float sceneZ = d >= 0.99999 ? 1e9 : -perspectiveDepthToViewZ(d, cameraNear, cameraFar);
  if (vDepth > sceneZ) discard;
  // capsule-shaped streak with soft edges
  float ax = max(abs(vLocal.x) - (vRound - 1.0), 0.0);
  float r = length(vec2(ax, vLocal.y));
  float a = (1.0 - smoothstep(0.55, 1.0, r)) * vAlpha;
  if (a < 0.002) discard;
  gl_FragColor = vec4(tint * a, a);
}
`

// Light the rain sees, estimated once per frame for the whole frame: the mean
// of sky pixels in the upper half (pixel 0, alpha = sky fraction) and the mean
// of the frame (pixel 1), from a 64×36 grid, eased over ~0.2 s of scene time.
// (It used to come from a handful of single pixels at fixed screen spots: as
// the camera moved, a light, a window or a building edge crossing one of
// them changed the colour of the rain veil across the whole frame. A 16×9
// grid still let a few lit windows decide the mean of a night city: which
// samples hit one changes with the output size, and a still came out with a
// far brighter veil than the viewport, user 2026-12-13.)
const envFrag = /* glsl */ `
uniform sampler2D inputBuffer;
uniform sampler2D depthBuffer;
uniform sampler2D prev;
uniform float alpha;
varying vec2 vUv;
void main() {
  vec3 acc = vec3(0.0), all = vec3(0.0);
  float n = 0.0;
  for (int j = 0; j < 36; j++) for (int i = 0; i < 64; i++) {
    vec2 uv = vec2((float(i) + 0.5) / 64.0, (float(j) + 0.5) / 36.0);
    vec3 c = min(texture2D(inputBuffer, uv).rgb, vec3(64.0));
    // NaN by its bits: Windows' shader compiler may drop isnan() (warning X3577)
    if (any(greaterThan(floatBitsToUint(c) & uvec3(0x7fffffffu), uvec3(0x7f800000u)))) c = vec3(0.0);
    all += c;
    if (uv.y > 0.5 && texture2D(depthBuffer, uv).r >= 0.99999) { acc += c; n += 1.0; }
  }
  vec4 pr = texture2D(prev, vUv);
  vec4 cur;
  if (vUv.x < 0.5) cur = vec4(n > 0.0 ? acc / n : pr.rgb, n / 1152.0);
  else cur = vec4(all / 2304.0, 1.0);
  gl_FragColor = mix(pr, cur, alpha);
}
`

const compFrag = /* glsl */ `
#include <packing>
uniform sampler2D inputBuffer;
uniform sampler2D particles;
uniform vec2 texel;
uniform float isSnow;
uniform float brightness;
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
uniform mat4 projInv;
uniform mat3 viewToEnuW;   // world-anchored frame (fixed 0.1° cell)
uniform vec3 camEnuW;
uniform float groundZ;     // ground height in that frame, under the camera
uniform float rainVol;     // 0..1
uniform float snowSigma;   // snow extinction, 1/m (0: none)
uniform float snowFall;    // snow fall speed, m/s
uniform vec2 windH;        // m/s, ENU
uniform float time;
// the shot's own time: the large shafts and streamers are placed by it, so the viewport
// shows the veil an export of this frame gets (they drifted on the viewport's free clock)
uniform vec2 shaftRun;
uniform vec2 run;          // how far the wind has carried what is near by "time" (m)
uniform float pxAngle;
uniform sampler2D envTex;
varying vec2 vUv;
vec3 tap(vec2 uv) { return texture2D(inputBuffer, clamp(uv, 0.001, 0.999)).rgb; }
// The sky the drops see (they refract the bright dome above): the frame's
// sky pixels when there are any; looking down there are none, then estimate
// the dome from the ground it lights, which an overcast sky outshines ~3x.
vec3 skyDome() {
  vec4 sk = texture2D(envTex, vec2(0.25, 0.5));
  vec3 around = texture2D(envTex, vec2(0.75, 0.5)).rgb;
  return mix(around * 3.0, sk.rgb, smoothstep(0.0, 0.08, sk.a));
}
// whole-number hash of a cell: the same in the viewport and the render engine (sin() of large numbers was not)
float rHash(vec2 p) { uvec2 q = uvec2(ivec2(floor(p + 0.5))) * uvec2(1597334673u, 3812015801u); return float((q.x ^ q.y) * 1597334673u) * 2.3283064e-10; }
float rNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(rHash(i), rHash(i + vec2(1.0, 0.0)), u.x), mix(rHash(i + vec2(0.0, 1.0)), rHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
vec3 rainVolume(vec3 col, vec3 env) {
  float d = texture2D(depthBuffer, vUv).r;
  vec4 vp = projInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 dirV = normalize(vp.xyz / vp.w);
  float dmax = 4000.0;
  if (d < 0.99999) dmax = min(dmax, -perspectiveDepthToViewZ(d, cameraNear, cameraFar) / max(-dirV.z, 1e-3));
  float t0 = 50.0;
  if (dmax <= t0) return col;
  vec3 dirE = viewToEnuW * dirV;
  // heavy rain: a couple of km visibility on average, far less inside a shaft
  float sigma0 = pow(rainVol, 1.5) * 0.0014;
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float Tacc = 1.0;
  vec3 L = vec3(0.0);
  float tPrev = t0;
  for (int i = 1; i <= 24; i++) {
    float t = max(t0 * pow(dmax / t0, (float(i) - 1.0 + jit) / 24.0), tPrev);
    if (i == 24) t = dmax;
    float seg = t - tPrev;
    float tm = 0.5 * (t + tPrev);
    tPrev = t;
    vec3 p = camEnuW + dirE * tm;
    float h = p.z - groundZ;
    float vf = 1.0 - smoothstep(800.0, 1500.0, h);
    // shafts drift with the wind and lean: rain at height h left the cloud
    // base (~1.2 km) (1200 - h) / 6.5 s ago
    vec2 q = p.xy - shaftRun + windH * ((1200.0 - h) / 6.5);
    float sh = rNoise(q / 700.0) * 0.6 + rNoise(q / 260.0 + 7.3) * 0.4;
    float shaft = smoothstep(0.3, 0.8, sh);
    // falling sheets: long vertical, narrow horizontal texture moving down,
    // drawn only where it resolves to a few pixels
    float k = 1.0 - smoothstep(1.5, 6.0, tm * pxAngle);
    float sheet = k > 0.0 ? rNoise(vec2(dot(q, vec2(0.71, 0.71)) / 5.0, (p.z + 6.5 * time) / 55.0)) - 0.5 : 0.0;
    float dens = sigma0 * vf * (0.2 + 1.9 * shaft) * (1.0 + 1.2 * k * sheet);
    float T = exp(-max(dens, 0.0) * seg);
    L += Tacc * (1.0 - T) * env;
    Tacc *= T;
  }
  return col * Tacc + L;
}
// Falling snow beyond the flakes drawn one by one: a volume that dims what is
// behind it (extinction from the visibility in snow) and adds the light the
// flakes scatter. Its density moves with the snow: streamers and gusts
// drifting with the wind, and, where it resolves, a fine texture of flake
// clumps falling past (snow at 20-150 m reads as moving grain, not a flat fog).
vec3 snowVolume(vec3 col, vec3 env) {
  float d = texture2D(depthBuffer, vUv).r;
  vec4 vp = projInv * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 dirV = normalize(vp.xyz / vp.w);
  float dmax = 4000.0;
  if (d < 0.99999) dmax = min(dmax, -perspectiveDepthToViewZ(d, cameraNear, cameraFar) / max(-dirV.z, 1e-3));
  float t0 = 12.0;
  if (dmax <= t0) return col;
  vec3 dirE = viewToEnuW * dirV;
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float Tacc = 1.0;
  vec3 L = vec3(0.0);
  float tPrev = t0;
  for (int i = 1; i <= 16; i++) {
    float t = max(t0 * pow(dmax / t0, (float(i) - 1.0 + jit) / 16.0), tPrev);
    if (i == 16) t = dmax;
    float seg = t - tPrev;
    float tm = 0.5 * (t + tPrev);
    tPrev = t;
    vec3 p = camEnuW + dirE * tm;
    float h = p.z - groundZ;
    // snow falls from a low cloud base
    float vf = 1.0 - smoothstep(600.0, 1200.0, h);
    // where the snow at this height was when it left the cloud: streamers
    // lean and drift with the wind
    vec2 q = p.xy - shaftRun + windH * ((1000.0 - h) / snowFall);
    float band = rNoise(q / 500.0) * 0.6 + rNoise(q / 180.0 + 3.1) * 0.4;
    float dens = snowSigma * vf * (0.55 + 0.9 * band);
    // fine falling texture, only where it spans a few pixels
    float k = 1.0 - smoothstep(0.6, 2.5, tm * pxAngle);
    if (k > 0.0) {
      vec3 f = vec3(p.xy - run, p.z + snowFall * time) / 1.4;
      float g = rNoise(f.xy + floor(f.z) * 17.13) * (1.0 - fract(f.z)) + rNoise(f.xy + floor(f.z + 1.0) * 17.13) * fract(f.z);
      dens *= 1.0 + 1.1 * k * (g - 0.5);
    }
    float T = exp(-max(dens, 0.0) * seg);
    L += Tacc * (1.0 - T) * env;
    Tacc *= T;
  }
  return col * Tacc + L;
}
void main() {
  vec3 col = texture2D(inputBuffer, vUv).rgb;
  // What a snowflake looks like: a white matte (albedo ~0.85) aggregate seen
  // side-on, its top lit by the sky dome, its sides and underside by the
  // darker ground and air below. Against a bright overcast sky, or the snow
  // veil, that is darker (flakes read grey there, as on camera); against
  // buildings and trees it is white.
  vec3 skyS = skyDome();
  vec3 aroundS = texture2D(envTex, vec2(0.75, 0.5)).rgb;
  vec3 flakeL = 0.85 * (0.5 * skyS + 0.5 * min(aroundS, skyS));
  // The veil a whole snowfall makes is lit by the grey snow cloud above it, as
  // rain's is: mostly neutral, at 0.7 of the dome (flakes are whiter than
  // drops: rain's is 0.6). It was 0.9 of the dome, and looking down the dome is
  // estimated as 3x the ground, so the veil came out ~2.7x the ground it hides
  // and washed the frame out to white (user 2026-12-14, as rain did before 0.5.9).
  if (snowSigma > 0.0) col = snowVolume(col, mix(vec3(dot(skyS, vec3(0.2126, 0.7152, 0.0722))), skyS, 0.35) * 0.7);
  if (rainVol > 0.0) {
    vec3 skyC = skyDome();
    // big drops scatter neutrally (Mie) and are lit by the grey cloud base, not the blue sky
    vec3 envR = mix(vec3(dot(skyC, vec3(0.2126, 0.7152, 0.0722))), skyC, 0.35) * 0.6;
    col = rainVolume(col, envR);
  }
  vec4 p = texture2D(particles, vUv);
  if (p.a <= 0.0) { gl_FragColor = vec4(col, 1.0); return; }
  // radiance a drop refracts / a flake reflects: the wide surroundings
  // (mostly the sky above), not the pixel behind it
  vec3 env = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    float a = float(i) * 1.047;
    env += tap(vUv + vec2(cos(a), sin(a)) * 0.08);
  }
  env /= 6.0;
  // drops act as tiny wide-angle lenses: they show the bright sky dome
  vec3 sky = skyDome();
  env = env * 0.5 + sky * 0.5;
  float L = dot(env, vec3(0.2126, 0.7152, 0.0722));
  vec3 lit = isSnow > 0.5 ? flakeL : mix(col, max(env, sky), 0.65);
  vec3 dropCol = lit * brightness * (p.rgb / max(p.a, 1e-4));
  gl_FragColor = vec4(mix(col, dropCol, clamp(p.a, 0.0, 1.0)), 1.0);
}
`

const fsVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }
`

import { HalfFloatType, LinearFilter, NearestFilter, WebGLRenderTarget as RT } from 'three'
import { enu, geoToECEF } from '../lib/geo'

export interface PrecipParams {
  rain: number // 0..1
  snow: number // 0..1
  wind: Vector3 // ENU m/s
  camVel: Vector3 // ENU m/s
  camLocal: Vector3 // anchored ENU position
  enuBasis: Matrix3 // ENU → world (ECEF) rotation
  shutter: number // seconds
  time: number
  run: Vector2 // how far the wind has carried drops and flakes by `time` (m, ENU)
  shaftRun: Vector2 // and the shafts and streamers, which follow the shot's own time
  focusDist: number
  cocK: number
  agl: number // camera height above ground (m)
  snowVis?: number // Snow visibility: scales how far you see through the falling snow (1 = as weather reports grade it)
  snowFlakes?: number // Snow flakes: scales how many flakes are drawn near the camera (1 = their real density)
}

/** how far lamps and lit windows carry (m): clear air cut by haze, fog, rain and snowfall (Snow visibility
 *  thins or thickens the snow's share as it does the falling snow itself) */
export function lightVisibilityM(v: Record<string, number | undefined>, floor = 800): number {
  return 80000 * Math.pow(1 - Math.min(0.97, v.haze ?? 0), 2) * (1 - 0.95 * (v.fog ?? 0)) * (1 - 0.7 * (v.rain ?? 0))
    * Math.pow(1 - 0.8 * (v.snow ?? 0), 1 / Math.max(0.05, v.snowVis ?? 1)) + floor
}

/** how far you see through falling snow (m), at a snowfall amount and the Snow visibility scale */
export function snowVisibilityM(amount: number, scale = 1): number {
  return 12000 * Math.pow(30, -amount) * Math.max(0.05, scale)
}

export class PrecipPass extends Pass {
  params: PrecipParams
  viewCamera: Camera
  private particleTarget: RT
  private mat: ShaderMaterial
  private comp: ShaderMaterial
  private pScene = new Scene()
  private pCam = new OrthographicCamera()
  private mesh: Mesh
  private _viewRot = new Matrix3()
  private _m4 = new Matrix4()
  private _o = new Vector3()
  private _rot = new Matrix3()
  private _camRot = new Matrix3()
  private envMat: ShaderMaterial
  private envRT: [RT, RT]
  private envIdx = 0
  private envTime = Number.NaN

  constructor(camera: Camera) {
    super('PrecipPass')
    this.viewCamera = camera
    this.needsDepthTexture = true
    this.needsSwap = true
    this.params = {
      rain: 0, snow: 0, wind: new Vector3(), camVel: new Vector3(), camLocal: new Vector3(), enuBasis: new Matrix3(),
      shutter: 1 / 48, time: 0, run: new Vector2(), shaftRun: new Vector2(), focusDist: 1000, cocK: 0, agl: 100,
    }
    this.particleTarget = new RT(1, 1, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
    const g = new InstancedBufferGeometry()
    const quad = new PlaneGeometry(2, 2)
    g.index = quad.index
    g.setAttribute('position', quad.getAttribute('position'))
    const seeds = new Float32Array(COUNT * 4)
    for (let i = 0; i < COUNT * 4; i++) seeds[i] = Math.random()
    g.setAttribute('seed', new InstancedBufferAttribute(seeds, 4))
    g.instanceCount = COUNT
    this.mat = new ShaderMaterial({
      vertexShader: vert, fragmentShader: frag, depthTest: false, depthWrite: false, transparent: true,
      blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
      uniforms: {
        boxSize: new Uniform(new Vector3(40, 40, 30)), layerOffset: new Uniform(new Vector3()), downpour: new Uniform(0),
        camLocal: new Uniform(new Vector3()), fallVel: new Uniform(new Vector3()),
        camVel: new Uniform(new Vector3()), time: new Uniform(0), run: new Uniform(new Vector2()), shutter: new Uniform(1 / 48), enuToView: new Uniform(new Matrix3()),
        projMat: new Uniform(new Matrix4()), resolution: new Uniform(new Vector2(1, 1)), density: new Uniform(0), dropSize: new Uniform(0.002), represent: new Uniform(1),
        cocK: new Uniform(0), focusDist: new Uniform(1000), isSnow: new Uniform(0), depthBuffer: new Uniform(null),
        cameraNear: new Uniform(1), cameraFar: new Uniform(1e7), tint: new Uniform(new Vector3(1, 1, 1)),
        innerHalf: new Uniform(new Vector3()),
      },
    })
    this.mesh = new Mesh(g, this.mat)
    this.mesh.frustumCulled = false
    this.pScene.add(this.mesh)
    this.comp = new ShaderMaterial({
      vertexShader: fsVert, fragmentShader: compFrag, depthTest: false, depthWrite: false, blending: NoBlending,
      uniforms: {
        inputBuffer: new Uniform(null), particles: new Uniform(this.particleTarget.texture), texel: new Uniform(new Vector2()), isSnow: new Uniform(0), brightness: new Uniform(1),
        depthBuffer: new Uniform(null), cameraNear: new Uniform(1), cameraFar: new Uniform(1e7), projInv: new Uniform(new Matrix4()),
        viewToEnuW: new Uniform(new Matrix3()), camEnuW: new Uniform(new Vector3()), groundZ: new Uniform(0), rainVol: new Uniform(0),
        windH: new Uniform(new Vector2()), time: new Uniform(0), run: new Uniform(new Vector2()), shaftRun: new Uniform(new Vector2()), pxAngle: new Uniform(0.001), envTex: new Uniform(null),
        snowSigma: new Uniform(0), snowFall: new Uniform(1),
      },
    })
    const envOpts = { type: HalfFloatType, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter }
    this.envRT = [new RT(2, 1, envOpts), new RT(2, 1, envOpts)]
    this.envMat = new ShaderMaterial({
      vertexShader: fsVert, fragmentShader: envFrag, depthTest: false, depthWrite: false, blending: NoBlending,
      uniforms: { inputBuffer: new Uniform(null), depthBuffer: new Uniform(null), prev: new Uniform(null), alpha: new Uniform(1) },
    })
    this.fullscreenMaterial = this.comp
  }

  override setDepthTexture(depthTexture: Texture, _packing: DepthPackingStrategies = BasicDepthPacking): void {
    this.mat.uniforms.depthBuffer.value = depthTexture
    this.comp.uniforms.depthBuffer.value = depthTexture
    this.envMat.uniforms.depthBuffer.value = depthTexture
  }

  override setSize(width: number, height: number): void {
    this.particleTarget.setSize(width, height)
    this.mat.uniforms.resolution.value.set(width, height)
    this.comp.uniforms.texel.value.set(1 / width, 1 / height)
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget, outputBuffer: WebGLRenderTarget): void {
    const p = this.params
    const snow = p.snow > p.rain
    const amount = Math.max(p.rain, p.snow)
    const cam = this.viewCamera as PerspectiveCamera
    const u = this.mat.uniforms
    // rain: 6.5 m/s terminal velocity, 2 mm drops; snow: 1 m/s, 6 mm flakes
    const fall = snow ? 1.0 : 6.5
    ;(u.fallVel.value as Vector3).set(p.wind.x, p.wind.y, -fall)
    ;(u.camVel.value as Vector3).copy(p.camVel)
    ;(u.camLocal.value as Vector3).copy(p.camLocal)
    u.time.value = p.time
    ;(u.run.value as Vector2).copy(p.run)
    u.shutter.value = p.shutter
    // Snow by its visibility, as weather reports grade it: light snow ~2 km
    // and more (0.3: ~4 km), moderate ~0.8–1.6 km (0.7: ~1.1 km), heavy
    // ≤ 400 m (1). Extinction 3.912 / visibility; flakes (mean
    // diameter 3–7 mm, exponential spectrum so <D²> = 2 D̄², extinction
    // efficiency 2) give the number of flakes per m³ that blocks that much.
    // The Snow visibility control scales the haze (the volume) and Snow flakes
    // the flakes drawn one by one, apart (user 2026-12-14: snow washed the frame
    // out). Same in native/engine/src/precip.rs.
    const snowVisBase = snowVisibilityM(amount, 1)
    const snowSigmaBase = snow ? 3.912 / snowVisBase : 0
    const snowSigma = snow ? 3.912 / snowVisibilityM(amount, p.snowVis ?? 1) : 0
    const flakeD = 0.003 + 0.004 * amount
    const flakesPerM3 = snowSigmaBase / (Math.PI * flakeD * flakeD) * Math.max(0, p.snowFlakes ?? 1)
    // drop-size spectrum shifts larger with intensity (drizzle ~1 mm, downpour 3–5 mm)
    u.dropSize.value = snow ? flakeD : 0.0012 + 0.0018 * amount
    u.isSnow.value = snow ? 1 : 0
    u.downpour.value = snow ? 0 : Math.max(0, (amount - 0.6) / 0.4) ** 2
    u.cocK.value = p.cocK
    u.focusDist.value = Math.max(p.focusDist, 0.3)
    u.cameraNear.value = cam.near
    u.cameraFar.value = cam.far
    ;(u.projMat.value as Matrix4).copy(cam.projectionMatrix)
    // ENU → view rotation = view rotation * ENU basis
    this._m4.copy(cam.matrixWorldInverse)
    this._viewRot.setFromMatrix4(this._m4)
    ;(u.enuToView.value as Matrix3).copy(this._viewRot).multiply(p.enuBasis)

    renderer.setRenderTarget(this.particleTarget)
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, false, false)
    if (amount > 0.001) {
      const ac = renderer.autoClear
      renderer.autoClear = false
      // Nested boxes around the camera: a dense near layer (the big streaks
      // right in front of the lens), the mid layer, and a large sparse far
      // layer that reads as sheets of rain. Heavy rain fills the near layers
      // much faster than light rain, as real drop-size spectra do.
      // Snow layers are shells (each skips the box inside it), drawn at the
      // real flake density where the particles allow; farther out each drawn
      // flake stands for a few more, and the snow volume carries the rest.
      const snowBoxes = [[7, 7, 6], [24, 24, 16], [80, 80, 44]]
      const layers = snow
        ? snowBoxes.map(box => ({ box, d: Math.min(1, flakesPerM3 * box[0] * box[1] * box[2] / COUNT) }))
        : [{ box: [12, 12, 10], d: Math.min(1, amount * amount * 1.1) }, { box: [36, 36, 28], d: Math.min(1, amount * 1.2) }, { box: [110, 110, 60], d: Math.min(1, Math.pow(amount, 1.5)) }]
      for (const [i, L] of layers.entries()) {
        if (L.d <= 0.002) continue
        ;(u.layerOffset.value as Vector3).set(i * 0.37, i * 0.61, i * 0.23)
        ;(u.boxSize.value as Vector3).set(L.box[0], L.box[1], L.box[2])
        u.density.value = L.d
        // heavy rain: ~600 drops/m³ of a millimetre or more; snow: drawn 1:1
        const vol = L.box[0] * L.box[1] * L.box[2]
        u.represent.value = snow ? Math.min(4, Math.max(1, flakesPerM3 * vol / (COUNT * L.d))) : Math.min(10, Math.max(1, 600 * amount * vol / (COUNT * L.d)))
        const inner = snow && i > 0 ? snowBoxes[i - 1] : null
        ;(u.innerHalf.value as Vector3).set(inner ? inner[0] / 2 : 0, inner ? inner[1] / 2 : 0, inner ? inner[2] / 2 : 0)
        renderer.render(this.pScene, this.pCam)
      }
      renderer.autoClear = ac
    }
    const cu = this.comp.uniforms
    cu.inputBuffer.value = inputBuffer.texture
    if (amount > 0.001) {
      // ease the rain's light over ~0.2 s of scene time; a jump (scrub, cut,
      // export start) takes the new frame as is
      const dt = p.time - this.envTime
      const alpha = Number.isFinite(dt) && dt >= 0 && dt < 0.5 ? 1 - Math.exp(-dt / 0.2) : 1
      this.envTime = p.time
      const eu = this.envMat.uniforms
      eu.inputBuffer.value = inputBuffer.texture
      eu.prev.value = this.envRT[this.envIdx].texture
      eu.alpha.value = alpha
      this.envIdx ^= 1
      this.fullscreenMaterial = this.envMat
      renderer.setRenderTarget(this.envRT[this.envIdx])
      renderer.render(this.scene, this.camera)
      cu.envTex.value = this.envRT[this.envIdx].texture
    }
    cu.isSnow.value = snow ? 1 : 0
    // distant rain volume, in a world-anchored frame (a fixed 0.1° cell)
    cu.rainVol.value = snow ? 0 : p.rain
    cu.snowSigma.value = snowSigma
    cu.snowFall.value = 1.0
    if ((snow && snowSigma > 0) || (!snow && p.rain > 0)) {
      const pos = this._o.setFromMatrixPosition(cam.matrixWorld)
      const len = pos.length()
      const lat = Math.asin(pos.z / len) * 180 / Math.PI
      const lon = Math.atan2(pos.y, pos.x) * 180 / Math.PI
      const origin = geoToECEF(Math.round(lon * 10) / 10, Math.round(lat * 10) / 10, 0)
      const { east, north, up } = enu(origin)
      this._rot.set(east.x, east.y, east.z, north.x, north.y, north.z, up.x, up.y, up.z)
      ;(cu.viewToEnuW.value as Matrix3).copy(this._rot).multiply(this._camRot.setFromMatrix4(cam.matrixWorld))
      const ce = (cu.camEnuW.value as Vector3).copy(pos).sub(origin).applyMatrix3(this._rot)
      // the frame's z is height above the ellipsoid; without a ground reading, sea level
      cu.groundZ.value = p.agl > 0.5 ? ce.z - p.agl : 0
      ;(cu.projInv.value as Matrix4).copy(cam.projectionMatrixInverse)
      cu.cameraNear.value = cam.near
      cu.cameraFar.value = cam.far
      ;(cu.windH.value as Vector2).set(p.wind.x, p.wind.y)
      cu.time.value = p.time
      ;(cu.run.value as Vector2).copy(p.run)
      ;(cu.shaftRun.value as Vector2).copy(p.shaftRun)
      cu.pxAngle.value = 2 / (cam.projectionMatrix.elements[5] * Math.max(1, (this.mat.uniforms.resolution.value as Vector2).y))
    }
    this.fullscreenMaterial = this.comp
    renderer.setRenderTarget(this.renderToScreen ? null : outputBuffer)
    renderer.render(this.scene, this.camera)
  }

  override dispose(): void {
    super.dispose()
    this.particleTarget.dispose()
    this.envRT[0].dispose()
    this.envRT[1].dispose()
    this.envMat.dispose()
    this.mat.dispose()
    this.comp.dispose()
    this.mesh.geometry.dispose()
  }
}
