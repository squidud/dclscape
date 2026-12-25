// Physically based lens blur ("diaphragm" DOF).
//
//  1. CoC      – signed circle-of-confusion radius (px) per pixel from the thin
//                lens equation: real focal length, T-stop, focus distance and
//                sensor width. Negative = in front of the focus plane.
//  2. Tiles    – max |CoC| (and max near CoC) per 16 px tile, dilated so a
//                blurred foreground can spill over its neighbours.
//  3. Prefilter– half-resolution colour + CoC. Bright out-of-focus highlights
//                have their excess energy removed here; it is scattered back
//                in step 6 as real aperture sprites.
//  4. Gather   – scatter-as-gather at half res, with the kernel sized to the
//                tile's own blur (dense sampling for small blurs, no cap for
//                large ones). Samples are distributed over the actual iris:
//                blade polygon + curvature, cat-eye (optical vignetting by
//                the rear element), anamorphic oval. Far and near fields are
//                gathered separately: the background never bleeds onto a
//                sharp subject, the foreground spreads over it with coverage.
//  5. Composite– sharp → far blur by CoC, near field over the top.
//  6. Scatter  – every bright defocused texel is drawn as an instanced sprite
//                whose shape is evaluated analytically: blades, curvature,
//                rotation, cat-eye, squeeze, soap-bubble rim, onion rings and
//                longitudinal-CA fringing (purple in front, green behind).
//                Energy is conserved: a highlight spread over a larger disc
//                gets dimmer, a vignetted (cat-eye) disc loses light.

import { Pass } from 'postprocessing'
import {
  AddEquation, BasicDepthPacking, CustomBlending, FloatType, GLSL3, Vector3, Vector4, HalfFloatType, Matrix4, InstancedBufferGeometry, LinearFilter, Mesh,
  NearestFilter, OneFactor, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Uniform, Vector2, WebGLRenderTarget,
  type DepthPackingStrategies, type PerspectiveCamera, type Texture, type WebGLRenderer,
} from 'three'
import type { DepthMap } from './annotations'

const TILE = 16

const vertexShader = /* glsl */ `
out vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }
`

// shared aperture model ---------------------------------------------------------
const fragOut = /* glsl */ `
layout(location = 0) out highp vec4 fragColor;
`

const aperture = /* glsl */ `
#define PI 3.14159265
uniform float blades;
uniform float bladeCurve;
uniform float bladeRotation;
uniform float squeeze;
uniform float catEye;
uniform float aspect;
/** radius of the iris (unit circumcircle) in direction theta */
float irisRadius(float theta) {
  if (blades < 3.0) return 1.0;
  float seg = 2.0 * PI / blades;
  float a = mod(theta + bladeRotation, seg) - seg * 0.5;
  float r = cos(PI / blades) / cos(a);
  return mix(r, 1.0, bladeCurve);
}
/** anamorphic: the desqueezed bokeh is an upright oval, same area as the circle */
vec2 stretch(vec2 u) { return u * vec2(1.0 / sqrt(squeeze), sqrt(squeeze)); }
vec2 unstretch(vec2 p) { return p * vec2(sqrt(squeeze), 1.0 / sqrt(squeeze)); }
/** anamorphic edge bokeh: off centre the oval tilts toward the arc around the
    frame centre and bends into a lemon / crescent along it; none at the centre or
    the middles of the edges, most in the corners. Rotation + shear: area kept.
    o: offset in px, size: the bokeh's radius in px, uv: where in the frame. */
uniform float anaBend;
vec2 anaWarp(vec2 o, float size, vec2 uv) {
  if (anaBend <= 0.0) return o;
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);
  float rl = length(p);
  if (rl < 1e-4) return o;
  float r2 = rl * rl / (0.25 * (aspect * aspect + 1.0));
  vec2 n = p / rl, t = vec2(-n.y, n.x);
  float ot = dot(o, t) / size, on = dot(o, n) / size;
  on -= anaBend * r2 * 0.22 * ot * ot;
  vec2 w = (t * ot + n * on) * size;
  float a = anaBend * r2 * 0.4 * sin(2.0 * atan(p.y, p.x));
  float ca = cos(a), sa = sin(a);
  return vec2(ca * w.x - sa * w.y, sa * w.x + ca * w.y);
}
vec2 anaUnwarp(vec2 w, float size, vec2 uv) {
  if (anaBend <= 0.0) return w;
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);
  float rl = length(p);
  if (rl < 1e-4) return w;
  float r2 = rl * rl / (0.25 * (aspect * aspect + 1.0));
  float a = -anaBend * r2 * 0.4 * sin(2.0 * atan(p.y, p.x));
  float ca = cos(a), sa = sin(a);
  vec2 v = vec2(ca * w.x - sa * w.y, sa * w.x + ca * w.y);
  vec2 n = p / rl, t = vec2(-n.y, n.x);
  float ot = dot(v, t) / size, on = dot(v, n) / size + anaBend * r2 * 0.22 * ot * ot;
  return (t * ot + n * on) * size;
}
/** cat-eye: the iris image is clipped by the rear element's image, which
    slides outward with field position */
vec2 catOffset(vec2 uv) { return (uv - 0.5) * vec2(aspect, 1.0) * catEye * 1.4; }
`

const cocShader = /* glsl */ `
#include <packing>
uniform sampler2D inputBuffer;
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
uniform float focalMm;
uniform float fNumber;
uniform float focusM;
uniform vec4 tiltShift; // tan(half fov) x,y; projection centre offset x,y
uniform vec3 tilt; // axis dir x,y; 1/J (m^-1, sin(tilt)/f)
uniform float sensorWmm;
uniform float widthPx;
uniform float maxCoc;
uniform float edgeSoft;
uniform float aspect;
in vec2 vUv;
${fragOut}
// NaN by its bits: Windows' shader compiler may drop isnan() as 'never true' (warning X3577)
vec3 sanitize(vec3 c) { if (any(greaterThanEqual(floatBitsToUint(c) & uvec3(0x7fffffffu), uvec3(0x7f800000u)))) return vec3(0.0); return clamp(c, vec3(0.0), vec3(60000.0)); }
void main() {
  vec3 c = sanitize(texture(inputBuffer, vUv).rgb);
  float d = texture(depthBuffer, vUv).r;
  float dist = d >= 0.99999 ? 1e9 : -perspectiveDepthToViewZ(d, cameraNear, cameraFar);
  float f = focalMm * 0.001;
  float S = max(focusM, f * 1.01);
  if (tilt.z != 0.0) {
    // Scheimpflug: the plane of focus passes through the hinge line, a
    // distance J = f / sin(tilt) from the lens, and through the focus point on
    // the axis, so the in-focus depth varies across the frame:
    // S' = S / (1 - S * r / J), r = the ray slope along the tilt axis.
    vec2 r = (vUv * 2.0 - 1.0 + tiltShift.zw) * tiltShift.xy;
    float den = 1.0 - S * dot(r, tilt.xy) * tilt.z;
    S = den > 1e-4 ? max(S / den, f * 1.01) : 1e9;
  }
  float D = max(dist, f * 1.01);
  // thin lens: blur-disc diameter on the sensor = f² / (N (S − f)) · (D − S) / D
  float cocM = (f * f) / (fNumber * (S - f)) * (D - S) / D;
  float cocPx = cocM * 1000.0 / sensorWmm * widthPx * 0.5; // radius
  // field curvature / edge softness (stopping down sharpens the edges)
  vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);
  cocPx += sign(cocPx + 1e-4) * edgeSoft * dot(p, p) * widthPx * 0.004;
  fragColor = vec4(c, clamp(cocPx, -maxCoc, maxCoc));
}
`

// max |coc| (r) and max near coc (g) over a tile
const tileShader = /* glsl */ `
uniform sampler2D cocBuffer;
uniform vec2 srcSize;
in vec2 vUv;
${fragOut}
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * ${TILE};
  ivec2 lim = ivec2(srcSize) - 1;
  float mx = 0.0, nr = 0.0;
  for (int y = 0; y < ${TILE}; y += 2) for (int x = 0; x < ${TILE}; x += 2) {
    float c = texelFetch(cocBuffer, min(base + ivec2(x, y), lim), 0).a;
    mx = max(mx, abs(c));
    nr = max(nr, -c);
  }
  fragColor = vec4(mx, nr, 0.0, 1.0);
}
`

const dilateShader = /* glsl */ `
uniform sampler2D tileBuffer;
uniform int radius;
in vec2 vUv;
${fragOut}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 lim = textureSize(tileBuffer, 0) - 1;
  vec2 own = texelFetch(tileBuffer, p, 0).rg;
  float mx = own.r, nr = own.g;
  for (int y = -8; y <= 8; y++) for (int x = -8; x <= 8; x++) {
    if (abs(x) > radius || abs(y) > radius) continue;
    vec2 t = texelFetch(tileBuffer, clamp(p + ivec2(x, y), ivec2(0), lim), 0).rg;
    // a neighbour's blur reaches us only if its disc is big enough
    float reach = (max(abs(float(x)), abs(float(y))) - 1.0) * ${TILE}.0;
    if (t.r > reach) mx = max(mx, t.r);
    if (t.g > reach) nr = max(nr, t.g);
  }
  fragColor = vec4(mx, nr, 0.0, 1.0);
}
`

// excess energy of a highlight that is scattered as a sprite instead of gathered
const excessFn = /* glsl */ `
uniform float threshold;
vec3 excessOf(vec3 c, float coc) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float k = max(l - threshold, 0.0) / max(l, 1e-6);
  return c * k * smoothstep(2.0, 4.0, abs(coc));
}
`

const prefilterShader = /* glsl */ `
uniform sampler2D cocBuffer;
uniform vec2 texel; // full-res texel
${excessFn}
in vec2 vUv;
${fragOut}
void main() {
  vec3 acc = vec3(0.0); float coc = 0.0; float cmin = 1e9; float cmax = -1e9;
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(i & 1, i >> 1) - 0.5;
    vec4 s = texture(cocBuffer, vUv + o * texel);
    acc += s.rgb - excessOf(s.rgb, s.a);
    coc += s.a;
    cmin = min(cmin, s.a); cmax = max(cmax, s.a);
  }
  // keep the nearest CoC at depth edges so foreground silhouettes stay put
  float c = coc * 0.25;
  if (cmax - cmin > 4.0) c = cmin;
  fragColor = vec4(acc * 0.25, c);
}
`

const excessShader = /* glsl */ `
uniform sampler2D cocBuffer;
uniform vec2 texel; // full-res texel
${excessFn}
in vec2 vUv;
${fragOut}
void main() {
  // one quarter-res texel = 4×4 full-res pixels, read as 4 bilinear 2×2 taps
  vec3 e = vec3(0.0); float coc = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 o = (vec2(i & 1, i >> 1) - 0.5) * 2.0;
    vec4 s = texture(cocBuffer, vUv + o * texel);
    e += excessOf(s.rgb, s.a);
    coc += s.a;
  }
  // energy of the 16 pixels this texel stands for
  fragColor = vec4(e * 4.0, coc * 0.25);
}
`

const gatherShader = /* glsl */ `
uniform sampler2D halfBuffer;
uniform sampler2D tileBuffer;
uniform vec2 texel;      // full-res texel (offsets are in full-res px)
uniform int sampleCount;
uniform vec2 spin;       // x: pattern rotation (rad), y: radial phase 0..1 (varied per export sub-frame)
uniform float near;      // 1: gather the near field, 0: the far field
uniform float bokehEdge;
uniform float onion;
${aperture}
in vec2 vUv;
${fragOut}
#define GOLDEN 2.39996323
void main() {
  vec4 center = texture(halfBuffer, vUv);
  vec2 tile = texture(tileBuffer, vUv).rg;
  float R = near > 0.5 ? tile.g : tile.r; // kernel radius for this tile (px)
  if (R < 0.75) { fragColor = near > 0.5 ? vec4(0.0) : vec4(center.rgb, 1.0); return; }
  vec2 cat = catOffset(vUv);
  float n = float(sampleCount);
  vec3 acc = vec3(0.0); float wsum = 0.0; float cover = 0.0;
  float centerFar = max(center.a, 0.0);
  bool holeFill = near < 0.5 && center.a < -0.5;
  for (int i = 0; i < 512; i++) {
    if (i >= sampleCount) break;
    float fi = float(i) + spin.y;
    float r = sqrt(fi / n);
    float theta = fi * GOLDEN + spin.x;
    vec2 unit = vec2(cos(theta), sin(theta)) * r * irisRadius(theta + (near > 0.5 ? PI : 0.0));
    // a source at p − o lights us if o lies inside ITS bokeh shape
    if (length(unit * (near > 0.5 ? -1.0 : 1.0) + cat) > 1.0) continue;
    vec2 o = anaWarp(stretch(unit) * R, R, vUv);
    vec4 s = texture(halfBuffer, vUv - o * texel);
    float c = near > 0.5 ? -s.a : s.a;
    if (holeFill) {
      // what is behind a defocused foreground object is hidden from the camera
      // at this pixel; reconstruct it from the background around the object
      if (s.a < -0.5) continue;
      c = R;
    } else if (c <= 0.0) continue;
    // far field: a farther source cannot spread over a sharper, nearer centre
    if (near < 0.5 && !holeFill && s.a > centerFar) c = min(c, max(centerFar, 1.0) * 1.5 + 1.0);
    float d = r * R; // distance in iris units
    float inside = clamp(c - d + 0.5, 0.0, 1.0);
    if (inside <= 0.0) continue;
    // each source spreads its energy over its own disc: weight ∝ 1 / c²
    float rel = clamp(d / c, 0.0, 1.0);
    float prof = 1.0 + bokehEdge * (rel * rel - 0.33) * 1.5;
    prof *= 1.0 + onion * 0.5 * sin(rel * 30.0);
    float w = inside * max(prof, 0.05) * (R * R) / max(c * c, 0.25);
    acc += s.rgb * w;
    wsum += w;
    // near field: a source only covers what is behind it once it is actually
    // blurred. Ramping coverage in with the source's own CoC (the same ramp the
    // composite uses for the far field) keeps the result continuous where the
    // per-tile kernel switches on; otherwise every tile edge at that threshold
    // shows (stepped lines across flat ground in front of focus).
    float ramp = near > 0.5 ? smoothstep(0.75, 2.0, c) : 1.0;
    cover += inside * ramp * (R * R) / max(c * c, 0.25);
  }
  if (near > 0.5) {
    // premultiplied, so the bilinear upsample in the composite blends correctly
    // against empty (transparent) texels instead of darkening toward black
    float a = clamp(cover / n, 0.0, 1.0);
    fragColor = wsum > 0.0 ? vec4(acc / wsum * a, a) : vec4(0.0);
  } else {
    fragColor = wsum > 0.0 ? vec4(acc / wsum, 1.0) : vec4(center.rgb, 1.0);
  }
}
`

const compositeShader = /* glsl */ `
uniform sampler2D cocBuffer;
uniform sampler2D farBuffer;
uniform sampler2D nearBuffer;
uniform vec2 texel;
${excessFn}
in vec2 vUv;
${fragOut}
void main() {
  vec4 sharp = texture(cocBuffer, vUv);
  vec3 far = texture(farBuffer, vUv).rgb;
  vec4 nearF = texture(nearBuffer, vUv);
  float c = sharp.a;
  // in-focus pixels keep full resolution; blur takes over from ~1.5 px CoC
  float t = smoothstep(0.75, 2.0, abs(c));
  // (highlight excess was removed from the blurred fields; sprites add it back)
  vec3 col = mix(sharp.rgb, far, t);
  // blurred foreground over everything, with partial coverage at its edges
  col = col * (1.0 - nearF.a) + nearF.rgb; // near field is premultiplied
  fragColor = vec4(col, 1.0);
}
`

const spriteVert = /* glsl */ `
uniform sampler2D excessBuffer;
uniform vec2 excessSize;
uniform vec2 outSize;
uniform float areaK;      // area of the unit iris / π
uniform float squeezeU;
uniform float anaBendU;
uniform float catEyeU;
uniform float aspectU;
out vec3 vEnergy;
out vec2 vLocal;
out float vCoc;
out vec2 vCenterUv;
void main() {
  int id = gl_InstanceID;
  ivec2 tc = ivec2(id % int(excessSize.x), id / int(excessSize.x));
  vec4 e = texelFetch(excessBuffer, tc, 0);
  float c = abs(e.a);
  float lum = dot(e.rgb, vec3(0.2126, 0.7152, 0.0722));
  if (lum < 1e-4 || c < 2.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 centerUv = (vec2(tc) + 0.5) / excessSize;
  // quad over the bokeh's bounding box (oval + cat-eye margin)
  // a tilted, bent oval needs the long axis's reach both ways
  vec2 half_ = (anaBendU > 0.0 ? vec2(c * sqrt(squeezeU) * (1.0 + 0.3 * anaBendU)) : c * vec2(1.0 / sqrt(squeezeU), sqrt(squeezeU))) + 1.5;
  vec2 corner = position.xy; // -1..1
  vec2 px = centerUv * outSize + corner * half_;
  gl_Position = vec4(px / outSize * 2.0 - 1.0, 0.0, 1.0);
  vLocal = corner * half_;              // px from the centre
  vCoc = e.a;
  vCenterUv = centerUv;
  // energy spread over the iris area (cat-eye clipping removes light)
  vEnergy = e.rgb / (3.14159265 * c * c * areaK);
}
`

const spriteFrag = /* glsl */ `
uniform sampler2D cocBuffer;
uniform sampler2D nearBuffer;
uniform vec2 outSize;
uniform float bokehEdge;
uniform float onion;
uniform float fringe;
${aperture}
in vec3 vEnergy;
in vec2 vLocal;
in float vCoc;
in vec2 vCenterUv;
${fragOut}
void main() {
  float c = abs(vCoc);
  // in front of focus the blur is an inverted image of the pupil
  vec2 q = unstretch(anaUnwarp(vLocal, c, vCenterUv)) / c * (vCoc < 0.0 ? -1.0 : 1.0);
  float theta = atan(q.y, q.x);
  float rr = length(q);
  float edgeAA = 1.0 / c;
  float iris = 1.0 - smoothstep(irisRadius(theta) - edgeAA, irisRadius(theta) + edgeAA, rr);
  float cat = 1.0 - smoothstep(1.0 - edgeAA, 1.0 + edgeAA, length(q + catOffset(vCenterUv)));
  float m = iris * cat;
  if (m <= 0.0) discard;
  float rel = clamp(rr / irisRadius(theta), 0.0, 1.0);
  float prof = 1.0 + bokehEdge * (rel * rel - 0.33) * 1.5;
  prof *= 1.0 + onion * 0.5 * sin(rel * 30.0);
  // longitudinal CA: in-front bokeh rims go purple, behind-focus rims green
  vec3 rim = vCoc < 0.0 ? vec3(1.15, 0.82, 1.2) : vec3(0.85, 1.15, 0.88);
  vec3 tint = mix(vec3(1.0), rim, fringe * smoothstep(0.7, 1.0, rel));
  vec2 uv = gl_FragCoord.xy / outSize;
  // occlusion: a sharp object nearer than this highlight hides it,
  // and the blurred near field covers far highlights
  float destCoc = texture(cocBuffer, uv).a;
  float occl = 1.0;
  if (vCoc > 0.0) {
    occl *= smoothstep(vCoc * 0.4, vCoc * 0.7, destCoc);
    occl *= 1.0 - texture(nearBuffer, uv).a;
  }
  fragColor = vec4(vEnergy * m * max(prof, 0.05) * tint * occl, 1.0);
}
`

export interface DofParams {
  enabled: boolean
  focalMm: number
  fNumber: number
  focusM: number
  /** tilt-shift lens tilt (rad) and tilt-axis rotation (rad, 0 = vertical) */
  tilt?: number
  tiltAxis?: number
  sensorWmm: number
  blades: number
  bladeCurve: number
  /** iris rotation, radians */
  bladeRotation: number
  squeeze: number
  /** anamorphic edge bokeh: how much off-centre ovals tilt and bend (0 = upright everywhere) */
  anaBend?: number
  catEye: number
  bokehEdge: number
  onion: number
  edgeSoft: number
  /** 0..1 longitudinal chromatic aberration on bokeh rims */
  fringe: number
  /** scene luminance above which defocused highlights are scattered as sprites */
  highlightThreshold: number
  quality: number // gather samples
  /** sample-pattern rotation (rad) and radial phase (0..1); vary per export sub-frame */
  spin?: [number, number]
}

const rt = (w: number, h: number, nearest = false): WebGLRenderTarget =>
  new WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type: HalfFloatType, minFilter: nearest ? NearestFilter : LinearFilter, magFilter: nearest ? NearestFilter : LinearFilter, depthBuffer: false,
  })

const mat = (fragmentShader: string, uniforms: Record<string, Uniform>): ShaderMaterial =>
  new ShaderMaterial({ glslVersion: GLSL3, vertexShader, fragmentShader, uniforms, depthWrite: false, depthTest: false })

const apertureUniforms = (): Record<string, Uniform> => ({
  blades: new Uniform(9), bladeCurve: new Uniform(0.8), bladeRotation: new Uniform(0.3), squeeze: new Uniform(1), anaBend: new Uniform(0),
  catEye: new Uniform(0.3), aspect: new Uniform(1.77),
})

/** Area of the unit-circumradius iris relative to the unit circle. */
function irisArea(blades: number, curve: number): number {
  if (blades < 3) return 1
  let a = 0
  const N = 720
  for (let i = 0; i < N; i++) {
    const th = (i / N) * Math.PI * 2
    const seg = (2 * Math.PI) / blades
    const x = ((th % seg) + seg) % seg - seg / 2
    const r = Math.cos(Math.PI / blades) / Math.cos(x)
    const rr = r + (1 - r) * curve
    a += rr * rr
  }
  return a / N
}

export class DofPass extends Pass {
  viewCamera: PerspectiveCamera
  params: DofParams = {
    enabled: true, focalMm: 24, fNumber: 2.8, focusM: 1000, sensorWmm: 36, blades: 9, bladeCurve: 0.8, bladeRotation: 0.3,
    squeeze: 1, catEye: 0.3, bokehEdge: 0.2, onion: 0, edgeSoft: 0, fringe: 0.2, highlightThreshold: 1, quality: 96,
  }

  private cocTarget = rt(1, 1)
  get focusBuffer(): Texture { return this.cocTarget.texture }
  private tileTarget = rt(1, 1, true)
  private dilateTarget = rt(1, 1, true)
  private halfTarget = rt(1, 1)
  private excessTarget = rt(1, 1, true)
  private farTarget = rt(1, 1)
  private nearTarget = rt(1, 1)
  private cocMat: ShaderMaterial
  private tileMat: ShaderMaterial
  private dilateMat: ShaderMaterial
  private prefilterMat: ShaderMaterial
  private excessMat: ShaderMaterial
  private gatherMat: ShaderMaterial
  private compositeMat: ShaderMaterial
  private spriteMat: ShaderMaterial
  private spriteScene = new Scene()
  private spriteCam = new OrthographicCamera()
  private spriteGeo: InstancedBufferGeometry
  private w = 1
  // 1-px readback of the rendered depth, for focus picking (autofocus and
  // click-to-focus see birds, aircraft, cars and splats, not just the tiles)
  private pickTarget = new WebGLRenderTarget(1, 1, { type: FloatType, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter })
  private pickMat = mat(/* glsl */ `
uniform sampler2D depthBuffer;
uniform vec2 pickUv;
${fragOut}
void main() { fragColor = vec4(texture(depthBuffer, pickUv).r); }`, { depthBuffer: new Uniform(null), pickUv: new Uniform(new Vector2()) })
  private pickPx = new Float32Array(4)
  private pickLater = new Float32Array(4)
  private pickCam = new Matrix4()
  private picking = false
  // reduced-size map of scene depth, for labels hidden behind the scene
  private mapTarget = new WebGLRenderTarget(1, 1, { type: FloatType, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter })
  private mapPx = new Float32Array(4)
  private mapGot: DepthMap | null = null
  private mapSpare: Float32Array | null = null
  private mapping = false
  private mapAsked = 0
  private mapRun = 0
  private mapMat = mat(/* glsl */ `
#include <packing>
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
in vec2 vUv;
${fragOut}
void main() {
  float d = texture(depthBuffer, vUv).r;
  fragColor = vec4(d >= 0.99999 ? 1e9 : -perspectiveDepthToViewZ(d, cameraNear, cameraFar));
}`, { depthBuffer: new Uniform(null), cameraNear: new Uniform(1), cameraFar: new Uniform(1e7) })
  private pickDir = new Vector3()

  private areaKey = ''
  private areaK = 1

  constructor(camera: PerspectiveCamera) {
    super('DofPass')
    this.viewCamera = camera
    this.needsDepthTexture = true
    this.cocMat = mat(cocShader, {
      inputBuffer: new Uniform(null), depthBuffer: new Uniform(null), cameraNear: new Uniform(1), cameraFar: new Uniform(1e7),
      focalMm: new Uniform(24), fNumber: new Uniform(2.8), focusM: new Uniform(1000), sensorWmm: new Uniform(36),
      tiltShift: new Uniform(new Vector4(1, 1, 0, 0)), tilt: new Uniform(new Vector3()),
      widthPx: new Uniform(1920), maxCoc: new Uniform(80), edgeSoft: new Uniform(0), aspect: new Uniform(1.77),
    })
    this.tileMat = mat(tileShader, { cocBuffer: new Uniform(this.cocTarget.texture), srcSize: new Uniform(new Vector2()) })
    this.dilateMat = mat(dilateShader, { tileBuffer: new Uniform(this.tileTarget.texture), radius: new Uniform(4) })
    this.prefilterMat = mat(prefilterShader, { cocBuffer: new Uniform(this.cocTarget.texture), texel: new Uniform(new Vector2()), threshold: new Uniform(1) })
    this.excessMat = mat(excessShader, { cocBuffer: new Uniform(this.cocTarget.texture), texel: new Uniform(new Vector2()), threshold: new Uniform(1) })
    this.gatherMat = mat(gatherShader, {
      halfBuffer: new Uniform(this.halfTarget.texture), tileBuffer: new Uniform(this.dilateTarget.texture), texel: new Uniform(new Vector2()),
      sampleCount: new Uniform(96), spin: new Uniform(new Vector2(0, 0.5)), near: new Uniform(0), bokehEdge: new Uniform(0.2), onion: new Uniform(0), ...apertureUniforms(),
    })
    this.compositeMat = mat(compositeShader, {
      cocBuffer: new Uniform(this.cocTarget.texture), farBuffer: new Uniform(this.farTarget.texture), nearBuffer: new Uniform(this.nearTarget.texture),
      texel: new Uniform(new Vector2()), threshold: new Uniform(1),
    })
    this.spriteMat = new ShaderMaterial({
      glslVersion: GLSL3, vertexShader: spriteVert, fragmentShader: spriteFrag,
      uniforms: {
        excessBuffer: new Uniform(this.excessTarget.texture), excessSize: new Uniform(new Vector2(1, 1)), outSize: new Uniform(new Vector2(1, 1)),
        cocBuffer: new Uniform(this.cocTarget.texture), nearBuffer: new Uniform(this.nearTarget.texture),
        areaK: new Uniform(1), squeezeU: new Uniform(1), anaBendU: new Uniform(0), catEyeU: new Uniform(0), aspectU: new Uniform(1.77),
        bokehEdge: new Uniform(0.2), onion: new Uniform(0), fringe: new Uniform(0.2), ...apertureUniforms(),
      },
      depthTest: false, depthWrite: false, transparent: true,
      blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor,
      blendEquationAlpha: AddEquation, blendSrcAlpha: OneFactor, blendDstAlpha: OneFactor,
    })
    const quad = new PlaneGeometry(2, 2)
    this.spriteGeo = new InstancedBufferGeometry()
    this.spriteGeo.index = quad.index
    this.spriteGeo.setAttribute('position', quad.getAttribute('position'))
    this.spriteGeo.instanceCount = 0
    const sprites = new Mesh(this.spriteGeo, this.spriteMat)
    sprites.frustumCulled = false
    this.spriteScene.add(sprites)
    this.fullscreenMaterial = this.cocMat
  }

  override setDepthTexture(depthTexture: Texture, _packing: DepthPackingStrategies = BasicDepthPacking): void {
    this.cocMat.uniforms.depthBuffer.value = depthTexture
  }

  override setSize(width: number, height: number): void {
    this.w = width
    const hw = Math.ceil(width / 2), hh = Math.ceil(height / 2)
    const qw = Math.ceil(width / 4), qh = Math.ceil(height / 4)
    const tw = Math.ceil(width / TILE), th = Math.ceil(height / TILE)
    this.cocTarget.setSize(width, height)
    this.tileTarget.setSize(tw, th)
    this.dilateTarget.setSize(tw, th)
    this.halfTarget.setSize(hw, hh)
    this.farTarget.setSize(hw, hh)
    this.nearTarget.setSize(hw, hh)
    this.excessTarget.setSize(qw, qh)
    const texel = new Vector2(1 / width, 1 / height)
    for (const m of [this.prefilterMat, this.excessMat, this.gatherMat, this.compositeMat]) (m.uniforms.texel.value as Vector2).copy(texel)
    ;(this.tileMat.uniforms.srcSize.value as Vector2).set(width, height)
    this.cocMat.uniforms.widthPx.value = width
    const aspect = width / height
    this.cocMat.uniforms.aspect.value = aspect
    this.gatherMat.uniforms.aspect.value = aspect
    this.spriteMat.uniforms.aspect.value = aspect
    ;(this.spriteMat.uniforms.excessSize.value as Vector2).set(qw, qh)
    ;(this.spriteMat.uniforms.outSize.value as Vector2).set(width, height)
    this.spriteGeo.instanceCount = qw * qh
  }

  private draw(renderer: WebGLRenderer, m: ShaderMaterial, target: WebGLRenderTarget | null): void {
    this.fullscreenMaterial = m
    renderer.setRenderTarget(target)
    renderer.render(this.scene, this.camera)
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget, outputBuffer: WebGLRenderTarget | null): void {
    const p = this.params
    const cam = this.viewCamera
    // max blur radius scales with output width so the look is resolution-independent
    const maxCoc = Math.max(4, (this.w / 1920) * 90)
    const cu = this.cocMat.uniforms
    cu.inputBuffer.value = inputBuffer.texture
    cu.cameraNear.value = cam.near
    cu.cameraFar.value = cam.far
    cu.focalMm.value = p.focalMm
    cu.fNumber.value = p.enabled ? p.fNumber : 1e6
    cu.focusM.value = p.focusM
    {
      const e = this.viewCamera.projectionMatrix.elements
      ;(cu.tiltShift.value as Vector4).set(1 / e[0], 1 / e[5], e[8], e[9])
      const t = p.tilt ?? 0, a = p.tiltAxis ?? 0
      ;(cu.tilt.value as Vector3).set(Math.sin(a), Math.cos(a), Math.abs(t) > 1e-5 ? Math.sin(t) / (p.focalMm * 0.001) : 0)
    }
    cu.sensorWmm.value = p.sensorWmm
    cu.maxCoc.value = maxCoc
    cu.edgeSoft.value = p.enabled ? p.edgeSoft : 0

    for (const m of [this.gatherMat, this.spriteMat]) {
      const u = m.uniforms
      u.blades.value = p.blades
      u.bladeCurve.value = p.bladeCurve
      u.bladeRotation.value = p.bladeRotation
      u.squeeze.value = Math.max(1, p.squeeze)
      u.anaBend.value = p.squeeze > 1 ? p.anaBend ?? 0 : 0
      u.catEye.value = p.catEye
      u.bokehEdge.value = p.bokehEdge
      u.onion.value = p.onion
    }
    this.gatherMat.uniforms.sampleCount.value = Math.min(511, Math.round(p.quality))
    ;(this.gatherMat.uniforms.spin.value as Vector2).set(p.spin?.[0] ?? 0, p.spin?.[1] ?? 0.5)
    this.dilateMat.uniforms.radius.value = Math.min(8, Math.ceil(maxCoc / TILE) + 1)
    for (const m of [this.prefilterMat, this.excessMat, this.compositeMat]) m.uniforms.threshold.value = p.highlightThreshold
    const key = `${p.blades}|${p.bladeCurve}`
    if (key !== this.areaKey) { this.areaKey = key; this.areaK = irisArea(p.blades, p.bladeCurve) }
    const su = this.spriteMat.uniforms
    su.areaK.value = this.areaK
    su.squeezeU.value = Math.max(1, p.squeeze)
    su.anaBendU.value = p.squeeze > 1 ? p.anaBend ?? 0 : 0
    su.fringe.value = p.fringe

    this.draw(renderer, this.cocMat, this.cocTarget)
    this.draw(renderer, this.tileMat, this.tileTarget)
    this.draw(renderer, this.dilateMat, this.dilateTarget)
    this.draw(renderer, this.prefilterMat, this.halfTarget)
    this.draw(renderer, this.excessMat, this.excessTarget)
    this.gatherMat.uniforms.near.value = 0
    this.draw(renderer, this.gatherMat, this.farTarget)
    this.gatherMat.uniforms.near.value = 1
    this.draw(renderer, this.gatherMat, this.nearTarget)
    const out = this.renderToScreen ? null : outputBuffer
    this.draw(renderer, this.compositeMat, out)
    // highlight sprites, added on top
    renderer.setRenderTarget(out)
    const ac = renderer.autoClear
    renderer.autoClear = false
    renderer.render(this.spriteScene, this.spriteCam)
    renderer.autoClear = ac
    this.fullscreenMaterial = this.cocMat
  }

  /**
   * Distance in metres along the view ray to whatever was drawn at the given
   * NDC point in the last frame (Infinity for sky), or null before the first
   * frame. A synchronous 1-px readback: call it a few times a second, not per
   * pixel.
   */
  distanceAt(renderer: WebGLRenderer, ndcX: number, ndcY: number): number | null {
    if (!this.drawPick(renderer, ndcX, ndcY)) return null
    renderer.readRenderTargetPixels(this.pickTarget, 0, 0, 1, 1, this.pickPx)
    return this.pickedDistance(ndcX, ndcY)
  }

  /**
   * The same for the live view, a few frames late: `got` hears the distance once the graphics card has it. Waiting
   * for it on the spot held up the whole app, its panels too, for as long as the card needed for the frames before.
   */
  distanceLater(renderer: WebGLRenderer, ndcX: number, ndcY: number, got: (d: number) => void): boolean {
    if (this.picking) return true
    if (!this.drawPick(renderer, ndcX, ndcY)) return false
    this.picking = true
    this.pickCam.copy(this.viewCamera.projectionMatrixInverse)
    const n = this.cocMat.uniforms.cameraNear.value as number, f = this.cocMat.uniforms.cameraFar.value as number
    renderer.readRenderTargetPixelsAsync(this.pickTarget, 0, 0, 1, 1, this.pickLater)
      .then(() => { this.picking = false; got(this.pickedDistance(ndcX, ndcY, this.pickLater[0], this.pickCam, n, f)) }, () => { this.picking = false })
    return true
  }

  private drawPick(renderer: WebGLRenderer, ndcX: number, ndcY: number): boolean {
    const depth = this.cocMat.uniforms.depthBuffer.value as Texture | null
    if (depth == null) return false
    const u = this.pickMat.uniforms
    u.depthBuffer.value = depth
    ;(u.pickUv.value as Vector2).set(ndcX * 0.5 + 0.5, ndcY * 0.5 + 0.5)
    const prevMat = this.fullscreenMaterial, prevRt = renderer.getRenderTarget()
    this.fullscreenMaterial = this.pickMat
    renderer.setRenderTarget(this.pickTarget)
    renderer.render(this.scene, this.camera)
    renderer.setRenderTarget(prevRt)
    this.fullscreenMaterial = prevMat
    return true
  }

  private pickedDistance(ndcX: number, ndcY: number, z = this.pickPx[0], inverse = this.viewCamera.projectionMatrixInverse,
    n = this.cocMat.uniforms.cameraNear.value as number, f = this.cocMat.uniforms.cameraFar.value as number): number {
    if (!(z < 0.99999)) return Infinity
    const viewZ = (n * f) / ((f - n) * z - f) // negative, perspective depth
    const d = this.pickDir.set(ndcX, ndcY, -1).applyMatrix4(inverse)
    return -viewZ * d.length() / Math.max(1e-6, -d.z)
  }

  /**
   * View-axis distance (m) to what the last frame drew, at w x h (1e9 for
   * sky): RGBA floats, row 0 at the bottom, distance in red. A synchronous
   * readback, for labels that hide behind the scene.
   */
  distanceMap(renderer: WebGLRenderer, w: number, h: number): DepthMap | null {
    if (!this.drawMap(renderer, w, h)) return null
    if (this.mapPx.length !== w * h * 4) this.mapPx = new Float32Array(w * h * 4)
    renderer.readRenderTargetPixels(this.mapTarget, 0, 0, w, h, this.mapPx)
    return { w, h, z: this.mapPx, near: this.viewCamera.near }
  }

  /**
   * The same for the live view, without waiting for the graphics card: the newest map that has arrived, with the camera
   * it was seen by, so that what it hides is worked out from there. The first one is waited for.
   */
  distanceMapLater(renderer: WebGLRenderer, w: number, h: number): DepthMap | null {
    const now = performance.now()
    let m = this.mapGot
    if (m == null || now - this.mapAsked > 500) {
      const seen = this.distanceMap(renderer, w, h)
      m = this.mapGot = seen == null ? null : { ...seen, z: seen.z.slice(), from: this.eye() }
      this.mapAsked = now
      this.mapRun++
      this.mapping = false
      return m
    }
    this.mapAsked = now
    if (!this.mapping && this.drawMap(renderer, w, h)) {
      this.mapping = true
      const run = this.mapRun, from = this.eye(), near = this.viewCamera.near
      const z = this.mapSpare?.length === w * h * 4 ? this.mapSpare : new Float32Array(w * h * 4)
      this.mapSpare = null
      renderer.readRenderTargetPixelsAsync(this.mapTarget, 0, 0, w, h, z).then(() => {
        if (run !== this.mapRun) return
        this.mapping = false
        this.mapSpare = this.mapGot?.z ?? null
        this.mapGot = { w, h, z, near, from }
      }, () => { if (run === this.mapRun) this.mapping = false })
    }
    return m
  }

  /** where the camera is now */
  private eye(): NonNullable<DepthMap['from']> {
    const c = this.viewCamera
    c.updateMatrixWorld()
    return { view: c.matrixWorldInverse.clone(), projection: c.projectionMatrix.clone() }
  }

  private drawMap(renderer: WebGLRenderer, w: number, h: number): boolean {
    const depth = this.cocMat.uniforms.depthBuffer.value as Texture | null
    if (depth == null || w < 1 || h < 1) return false
    const u = this.mapMat.uniforms
    u.depthBuffer.value = depth
    u.cameraNear.value = this.viewCamera.near
    u.cameraFar.value = this.viewCamera.far
    if (this.mapTarget.width !== w || this.mapTarget.height !== h) this.mapTarget.setSize(w, h)
    const prevMat = this.fullscreenMaterial, prevRt = renderer.getRenderTarget()
    this.fullscreenMaterial = this.mapMat
    renderer.setRenderTarget(this.mapTarget)
    renderer.render(this.scene, this.camera)
    renderer.setRenderTarget(prevRt)
    this.fullscreenMaterial = prevMat
    return true
  }

  override dispose(): void {
    super.dispose()
    this.pickTarget.dispose(); this.pickMat.dispose(); this.mapTarget.dispose(); this.mapMat.dispose()
    for (const t of [this.cocTarget, this.tileTarget, this.dilateTarget, this.halfTarget, this.excessTarget, this.farTarget, this.nearTarget]) t.dispose()
    for (const m of [this.cocMat, this.tileMat, this.dilateMat, this.prefilterMat, this.excessMat, this.gatherMat, this.compositeMat, this.spriteMat]) m.dispose()
    this.spriteGeo.dispose()
  }
}
