// Physically-motivated lens glare. Replaces a generic threshold "bloom":
//
//  1. The scene (already exposed by the camera's exposure) is box-downsampled
//     into a quarter-res HDR pyramid (mipmaps).
//  2. Scatter-as-convolution: every pyramid cell that is bright enough draws a
//     point sprite of the lens's *diffraction PSF* (FFT of the actual iris,
//     see lib/optics.ts) weighted by its energy. Dim cells draw a small crop
//     of the PSF, very bright ones (the sun, glints) the whole thing, so the
//     spikes grow with brightness exactly like on a real sensor while the
//     cost stays tiny.
//  3. Ghosts: each bright cell also draws the iris-shaped double reflections
//     mirrored through the optical centre, coloured by the thin-film coating
//     reflectance and energy-conserving (spread over the ghost's area). So
//     every light source makes ghosts, not just the sun, and only bright ones
//     are visible — as in a real lens.
//  4. Anamorphic streaks from the cylinder elements.
//  5. Composite: + veiling halo (a heavy-tailed sum of pyramid levels, the
//     lens' wide-angle scatter), + lens dirt lit by the blurred highlights,
//     + global veiling glare.

import { Pass } from 'postprocessing'
import { DROP_OFFSET_MAX } from '../lib/optics'
import {
  AdditiveBlending,
  Color,
  HalfFloatType,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix4,
  Mesh,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Texture,
  Uniform,
  Vector2,
  Vector3,
  WebGLRenderTarget,
  type WebGLRenderer,
} from 'three'

const fsVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }
`

const downFrag = /* glsl */ `
uniform sampler2D inputBuffer;
uniform vec2 texel;
uniform float exposure;
// NaN by its bits: Windows' shader compiler may drop isnan() as 'never true' (warning X3577)
vec3 sanitize(vec3 c) { if (any(greaterThan(floatBitsToUint(c) & uvec3(0x7fffffffu), uvec3(0x7f800000u)))) return vec3(0.0); return min(max(c, vec3(0.0)), vec3(60000.0)); }
varying vec2 vUv;
void main() {
  // 4 bilinear taps = 4x4 box: stable, no fireflies
  vec3 c = texture2D(inputBuffer, vUv + texel * vec2(-1.0, -1.0)).rgb
         + texture2D(inputBuffer, vUv + texel * vec2( 1.0, -1.0)).rgb
         + texture2D(inputBuffer, vUv + texel * vec2(-1.0,  1.0)).rgb
         + texture2D(inputBuffer, vUv + texel * vec2( 1.0,  1.0)).rgb;
  c = sanitize(c * 0.25 * exposure);
  gl_FragColor = vec4(c, 1.0);
}
`

// --- light sources ------------------------------------------------------------
// The sprites below take their light from a grid of cells (8 or 16 px). Placed at the middle of its cell, a flare
// stood still until the sun reached the next cell (3 frames on, 3 off at 60 fps), and pulsed on the way. Each cell
// is read in taps of 4 px instead, and its light sits where the taps put it. The same in the engine's glare.wgsl.
const lightGLSL = /* glsl */ `
uniform float hdrRestore;
// The sky renderer and half-float buffers clip the sun disc at a few thousand
// times sky brightness; the real sun is ~10^5x. Restore that energy for
// near-clipped sources so ghosts/streaks have physically plausible strength.
uniform vec2 sunCellUv;   // sun position in uv (may be off-frame)
uniform float sunCellR;   // sun disc radius + one source cell, frame-height units
struct Light {
  vec3 c;    // mean colour of the cell
  vec2 at;   // where its light is, in cells from its middle
  float yy;  // mean square of that height, for the spread
};
float peak(vec3 c) { return max(max(c.r, c.g), c.b); }
vec3 tap(vec2 uv) { return textureLod(src, uv, 0.0).rgb; }
Light lightOf(vec2 cell, vec2 size, int n) {
  // Only the sun disc is clipped by the sky renderer. Headlights, glints and
  // lamps are rendered at their true luminance and must not be boosted.
  // How far: from the light in a window of one cell around the sun, so it stays the same as the sun crosses cells.
  float win = 1.0, boost = 0.0;
  if (length((cell - sunCellUv) * vec2(aspect, 1.0)) < sunCellR * 1.6 + size.y) {
    vec3 w = vec3(0.0);
    for (int k = 0; k < 16; k++) w += tap(sunCellUv + ((vec2(k % 4, k / 4) + 0.5) / 4.0 - 0.5) * size);
    win = max(peak(w) / 16.0, 1e-6);
    boost = hdrRestore * smoothstep(300.0, 2500.0, 0.8 * win);
  }
  Light o = Light(vec3(0.0), vec2(0.0), 0.0);
  float sum = 0.0;
  for (int k = 0; k < n * n; k++) {
    vec2 d = (vec2(k % n, k / n) + 0.5) / float(n) - 0.5;
    vec2 uv = cell + d * size;
    vec3 c = tap(uv);
    float nearSun = 1.0 - smoothstep(sunCellR, sunCellR * 1.6, length((uv - sunCellUv) * vec2(aspect, 1.0)));
    c *= 1.0 + boost * nearSun * smoothstep(0.3, 1.0, peak(c) / win);
    float l = peak(c);
    o.c += c;
    o.at += d * l;
    o.yy += d.y * d.y * l;
    sum += l;
  }
  o.c /= float(n * n);
  o.at /= max(sum, 1e-9);
  o.yy /= max(sum, 1e-9);
  return o;
}
`

// --- diffraction PSF sprites -------------------------------------------------
const psfVert = /* glsl */ `
attribute vec2 cell;
uniform sampler2D src;
uniform vec2 cellArea2; // uv size of one source cell
uniform float threshold;
uniform float aspect;
uniform float spriteFull; // full PSF size as a fraction of frame height
uniform float squeeze;
varying vec3 vColor;
varying vec2 vUv;
varying float vFrac;
${lightGLSL}void main() {
  Light li = lightOf(cell, cellArea2, 2);
  vec3 c = li.c;
  float I = peak(c);
  if (I < threshold) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vColor = vec3(0.0); vUv = vec2(0.0); vFrac = 1.0; return; }
  // visible extent of the PSF tail ~ cube root of brightness (tail ~ r^-3)
  float frac = clamp(0.1 * pow(I / threshold, 0.3333), 0.04, 1.0);
  vec2 halfSize = vec2(spriteFull * frac * 0.5 / aspect * squeeze, spriteFull * frac * 0.5);
  vec2 pos = cell + li.at * cellArea2 + position.xy * halfSize;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
  vUv = 0.5 + position.xy * 0.5 * frac;
  vFrac = frac;
  vColor = c;
}
`
const psfFrag = /* glsl */ `
uniform sampler2D psf;
uniform float gain;
varying vec3 vColor;
varying vec2 vUv;
varying float vFrac;
void main() {
  // Window the PSF to zero inside the sprite: for a very bright source
  // (a headlamp, a glint) the r^-3 tail is still visible where the sprite
  // ends, which showed as a hard-edged glowing box.
  float r = length(vUv - 0.5) * 2.0 / max(vFrac, 1e-3);
  float w = 1.0 - smoothstep(0.55, 1.0, r);
  gl_FragColor = vec4(vColor * texture2D(psf, vUv).rgb * gain * w, 1.0);
}
`

// --- ghosts ------------------------------------------------------------------
const MAX_GHOSTS = 12
const ghostVert = /* glsl */ `
attribute vec2 cell;
attribute float ghost;
uniform sampler2D src;
uniform vec2 cellArea2; // uv size of one source cell
uniform float aspect;
uniform float squeeze;
uniform float ghostCount;
uniform float ghostPos[${MAX_GHOSTS}];
uniform float ghostSize[${MAX_GHOSTS}];
uniform vec3 ghostTint[${MAX_GHOSTS}];
uniform float ghostGain;
varying vec3 vColor;
varying vec2 vLocal;
varying float vSeed;
${lightGLSL}uniform float useSun;      // 1 = this draw is the single off-frame sun source
uniform vec2 sunCell;      // its uv (outside 0..1)
uniform vec3 sunColor;     // its energy in pyramid units, already attenuated by the hood
uniform sampler2D sunVis;  // 1x1 cloud transmittance toward the sun
varying vec2 vDir;
varying float vOff;
void main() {
  int gi = int(ghost);
  vec2 sp = sunCell;
  vec3 c = vec3(0.0);
  if (useSun > 0.5) c = sunColor * texture2D(sunVis, vec2(0.5)).r;
  else if (ghost < ghostCount) {
    Light li = lightOf(cell, cellArea2, 4);
    sp = cell + li.at * cellArea2;
    c = li.c;
  }
  vec2 offset = (sp - 0.5) * vec2(aspect, 1.0);
  float offAxis = length(offset);
  float size = ghostSize[gi] * (1.0 + min(offAxis, 1.2) * 0.3);
  vec2 halfSize = vec2(size / aspect / squeeze, size);
  float areaUv = 3.14159 * halfSize.x * halfSize.y;
  vec3 e = c * ghostTint[gi] * ghostGain * (cellArea2.x * cellArea2.y) / areaUv;
  // mechanical vignetting removes part of each ghost off-axis (see frag),
  // so the surviving energy drops
  e *= 1.0 - 0.6 * smoothstep(0.22, 1.3, offAxis);
  if (ghost >= ghostCount || max(max(e.r, e.g), e.b) < 0.0015) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vColor = vec3(0.0); vLocal = vec2(0.0); vSeed = 0.0; vDir = vec2(0.0); vOff = 0.0; return;
  }
  vec2 centre = 0.5 + (sp - 0.5) * ghostPos[gi];
  vec2 pos = centre + position.xy * halfSize * 1.15;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
  vLocal = position.xy * 1.15; // a little margin for the colour fringes
  vColor = e;
  vSeed = ghost;
  vDir = offAxis > 1e-4 ? offset / offAxis : vec2(0.0);
  // ghosts imaged far from the axis are clipped harder
  vOff = offAxis * abs(ghostPos[gi]);
}
`
const ghostFrag = /* glsl */ `
uniform float blades;
uniform float bladeCurve;
uniform float rotation;
uniform float dispersion;
varying vec3 vColor;
varying vec2 vLocal;
varying float vSeed;
varying vec2 vDir;
varying float vOff;
float iris(vec2 p) {
  float r = length(p);
  if (blades < 3.0) return r;
  float a = atan(p.y, p.x) + rotation;
  float seg = 6.2831853 / blades;
  float d = cos(floor(0.5 + a / seg) * seg - a) * r;
  return mix(d / cos(3.14159 / blades), r, bladeCurve);
}
float hash(float x) { return fract(sin(x) * 43758.5453); }
// one wavelength's ghost: the iris image, softened by its own defocus
float ghostShape(vec2 p, float soft, float ring) {
  float d = iris(p);
  float aa = fwidth(d) * 1.5 + soft;
  float disc = 1.0 - smoothstep(1.0 - aa, 1.0, d);
  // brighter rim, faint inner caustic; ring ghosts (curved-surface
  // reflections) keep mostly the rim. Each normalised to ~unit integral.
  float rim = smoothstep(0.7, 1.0, d) * disc;
  float caustic = exp(-pow((d - 0.71) * 10.0, 2.0));
  float filled = disc * (0.57 + 0.55 * rim + 0.18 * caustic);
  float annulus = disc * smoothstep(0.62, 0.92, d) * 2.4;
  return mix(filled, annulus, ring);
}
void main() {
  float h1 = hash(vSeed * 91.7 + 3.1), h2 = hash(vSeed * 17.3 + 9.4), h3 = hash(vSeed * 53.9 + 1.2);
  // some ghosts land near focus (crisp edge), most are soft
  float soft = mix(0.015, 0.28, h2 * h2);
  float ring = step(0.78, h3);
  // dispersion: each wavelength's ghost has a slightly different size
  float ca = dispersion * (0.5 + h1);
  vec3 body = vec3(
    ghostShape(vLocal * (1.0 - ca), soft, ring),
    ghostShape(vLocal, soft, ring),
    ghostShape(vLocal * (1.0 + ca), soft, ring));
  // mechanical vignetting: off-axis bundles are cut by the barrel and the
  // front/rear openings, leaving a cat's-eye shape
  float cut = length(vLocal + vDir * min(vOff, 1.4) * 1.1);
  body *= 1.0 - smoothstep(1.12 - soft * 0.5, 1.18 + soft, cut);
  body *= mix(0.85, 1.1, h1);
  gl_FragColor = vec4(vColor * body, 1.0);
}
`

// --- anamorphic streak ---------------------------------------------------------
const streakVert = /* glsl */ `
attribute vec2 cell;
uniform sampler2D src;
uniform vec2 cellArea2;
uniform float streakLen;
uniform float streakGain;
uniform float aspect;
varying vec3 vColor;
varying vec2 vLocal;
${lightGLSL}void main() {
  vec2 up = vec2(0.0, cellArea2.y);
  Light li = lightOf(cell, cellArea2, 4), la = lightOf(cell + up, cellArea2, 4), lb = lightOf(cell - up, cellArea2, 4);
  vec3 c = li.c;
  float lu = peak(c), lA = peak(la.c), lB = peak(lb.c), all = max(lu + lA + lB, 1e-6);
  // where the light of this cell and the ones above and below sits (in cells), and how far it spreads in height
  vec2 mid = (li.at * lu + (la.at + vec2(0.0, 1.0)) * lA + (lb.at - vec2(0.0, 1.0)) * lB) / all;
  float yy = (li.yy * lu + (la.yy + 2.0 * la.at.y + 1.0) * lA + (lb.yy - 2.0 * lb.at.y + 1.0) * lB) / all;
  float spread = sqrt(max(yy - mid.y * mid.y, 0.0));
  // A lone point source (lamp, headlight, sun glint) gives a thin line. A
  // field of them (glitter on night water, a lit facade) gives one per cell
  // row, and thin lines stacked a cell apart read as a striped pattern no
  // lens makes: there the streak spreads over about two cell rows so the
  // rows merge into the soft horizontal smear real anamorphics show.
  // Same energy either way (area below).
  float hy = mix(0.0022, cellArea2.y * 2.2, smoothstep(0.586, 0.81, spread)); // a point < 0.3, a field ~0.87
  vec2 halfSize = vec2(streakLen * 0.5, max(hy, 0.0022));
  // ∫ exp(-3|x|) * gauss over the sprite ≈ 0.66 * 0.25 of its area
  float area = 4.0 * halfSize.x * halfSize.y * 0.165;
  vec3 e = c * streakGain * (cellArea2.x * cellArea2.y) / area;
  if (max(max(e.r, e.g), e.b) < 0.002 * 0.0022 / halfSize.y) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vColor = vec3(0.0); vLocal = vec2(0.0); return; }
  // at the brightness centroid of the vertical neighbourhood, so a source
  // spanning two cell rows gives one streak, not two
  vec2 centre = cell + mid * cellArea2;
  // one pixel of the glare buffer (twice the size of src) more above and below: the line is thinner than that
  vLocal = position.xy * vec2(1.0, 1.0 + 0.5 / float(textureSize(src, 0).y) / halfSize.y);
  gl_Position = vec4((centre + vLocal * halfSize) * 2.0 - 1.0, 0.0, 1.0);
  vColor = e;
}
`
const streakFrag = /* glsl */ `
uniform vec3 streakColor;
varying vec3 vColor;
varying vec2 vLocal;
float erf(float x) {
  float q = x * x;
  return sign(x) * sqrt(1.0 - exp(-q * (1.2732 + 0.147 * q) / (1.0 + 0.147 * q)));
}
void main() {
  float x = abs(vLocal.x);
  // the line's profile exp(-9 y^2) averaged over the pixel: read at its middle, a line this thin
  // flickered as it slid from one row of pixels to the next
  float p = max(fwidth(vLocal.y), 1e-4);
  float across = 0.2954 * (erf(3.0 * (vLocal.y + 0.5 * p)) - erf(3.0 * (vLocal.y - 0.5 * p))) / p;
  float s = exp(-x * 3.0) * across * (1.0 - x);
  // core of the streak is hotter / whiter
  vec3 tint = mix(streakColor, vec3(1.0), exp(-x * 30.0) * 0.6);
  gl_FragColor = vec4(vColor * tint * s, 1.0);
}
`

// --- sun visibility probe ----------------------------------------------------------
// Transmittance of the sun's light reaching the camera, read from the clouds'
// beam shadow map (cascade 0 covers the camera). Below the cloud deck the ray
// crosses the whole cloud, so optical depth = the map's max optical depth.
// Rendered to 1x1 so ghosts and veil from an off-frame sun stay on the GPU.
const probeFrag = /* glsl */ `
precision highp sampler2DArray;
uniform sampler2DArray shadowMap;
uniform mat4 shadowMatrix;
uniform vec3 camPos;
uniform float hasShadow;
void main() {
  float t = 1.0;
  if (hasShadow > 0.5) {
    vec4 c = shadowMatrix * vec4(camPos, 1.0);
    vec2 uv = c.xy / c.w * 0.5 + 0.5;
    if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
      vec4 sh = texture(shadowMap, vec3(uv, 0.0));
      t = exp(-max(0.0, sh.b + sh.a));
    }
  }
  gl_FragColor = vec4(t, t, t, 1.0);
}
`

// --- composite -------------------------------------------------------------------
// Raindrops landing on the front element, animated. Same output as the still
// droplet texture (lib/optics dropletTexture): R = coverage, G/B = refraction
// offset in frame-height units premultiplied by coverage, A = rim. Three sizes
// of drop on cell grids; in each cell a drop lands at a random spot, beads up
// for a few seconds, the big ones run down the glass, then it dries and a new
// one lands elsewhere. Driven by shot time, so a render matches the preview.
const rainDropFrag = /* glsl */ `
uniform float time;
uniform float density;
uniform float aspectF;
uniform float offMax;
varying vec2 vUv;
vec3 h3(vec2 p) {
  vec3 q = vec3(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)), dot(p, vec2(419.2, 371.9)));
  return fract(sin(q) * 43758.5453);
}
void main() {
  vec2 P = vec2(vUv.x * aspectF, vUv.y);
  float cov = 0.0, rim = 0.0;
  vec2 off = vec2(0.0);
  for (int L = 0; L < 3; L++) {
    float fl = float(L);
    float S = L == 0 ? 3.5 : (L == 1 ? 8.0 : 18.0);      // cells per frame height
    float rMax = (L == 0 ? 0.36 : (L == 1 ? 0.33 : 0.3)) / S;
    vec2 ci = floor(P * S);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec2 c = ci + vec2(float(i), float(j));
      vec3 h = h3(c + fl * 17.31);
      if (h.x > density) continue;
      float T = 3.0 + h.y * 7.0;                        // seconds per drop
      float cyc = time / T + h.z;
      float ph = fract(cyc);
      float life = 0.8;
      if (ph > life) continue;                          // dry: waiting for the next drop
      float a = ph / life;
      vec3 k = h3(c * 1.7 + floor(cyc) * 3.17 + fl * 5.3);
      vec2 ctr = (c + 0.25 + 0.5 * k.xy) / S;
      float r = rMax * (0.45 + 0.55 * k.z) * smoothstep(0.0, 0.015, a);
      // heavy drops run down the glass late in their life, stretching
      float run = L == 2 ? 0.0 : smoothstep(0.45, 1.0, a) * (L == 0 ? 0.16 : 0.05) * step(0.45, k.z);
      ctr.y -= run;
      float stretch = 1.0 + run * S * 0.6;
      // drying: the bead shrinks and thins
      r *= 1.0 - 0.35 * smoothstep(0.7, 1.0, a);
      float thin = 1.0 - smoothstep(0.82, 1.0, a);
      vec2 d = P - ctr;
      vec2 dn = vec2(d.x, d.y > 0.0 ? d.y / stretch : d.y);  // tail above a running drop
      float q = length(dn) / max(r, 1e-5);
      if (q >= 1.0) continue;
      float cc = clamp((1.0 - q) * r * 864.0 / 1.5, 0.0, 1.0) * thin;
      if (cc > cov) {
        cov = cc;
        off = -1.55 * vec2(dn.x, dn.y);                 // flipped, minified view (k = -0.55)
        rim = pow(q, 6.0);
      }
    }
  }
  gl_FragColor = vec4(cov, 0.5 + 0.5 * cov * off.x / offMax, 0.5 + 0.5 * cov * off.y / offMax, cov * rim);
}
`

const compFrag = /* glsl */ `
uniform sampler2D inputBuffer;
uniform sampler2D glare;
uniform sampler2D pyramid;
uniform vec2 pyrSize;
vec3 tent(vec2 uv, float lod) {
  vec2 t = exp2(lod) / pyrSize; // one texel of this level
  vec3 c = vec3(0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    float w = (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0);
    c += textureLod(pyramid, uv + vec2(float(i), float(j)) * t, lod).rgb * w;
  }
  return c / 16.0;
}
uniform sampler2D dirt;
uniform float invExposure;
uniform float halo;
uniform float dirtAmount;
uniform float dirtBlur;
uniform vec2 sunUv;
uniform float sunAmt;
uniform vec3 sunTint;
uniform float aspect;
uniform float veil;
uniform vec3 veilTint;
uniform float sunVeil;
uniform sampler2D sunVis;
uniform float hasDirt;
uniform sampler2D drops;
uniform float hasDrops;
uniform float dropBlur;
uniform float dropAmount;
uniform float dropOffsetMax;
uniform float dirtBlades;
uniform float dirtBladeCurve;
// iris outline: radius scale toward direction t for an N-blade diaphragm
float irisR(float t) {
  if (dirtBlades < 3.0) return 1.0;
  float seg = 6.2831853 / dirtBlades;
  float d = cos(3.14159265 / dirtBlades) / cos(mod(t, seg) - seg * 0.5);
  return mix(d, 1.0, dirtBladeCurve);
}
// NaN by its bits: Windows' shader compiler may drop isnan() as 'never true' (warning X3577)
vec3 sanitize(vec3 c) { if (any(greaterThan(floatBitsToUint(c) & uvec3(0x7fffffffu), uvec3(0x7f800000u)))) return vec3(0.0); return min(max(c, vec3(0.0)), vec3(60000.0)); }
varying vec2 vUv;
void main() {
  vec3 col = sanitize(texture2D(inputBuffer, vUv).rgb);
  vec3 g = texture2D(glare, vUv).rgb;
  // heavy-tailed scatter kernel (~ r^-2) built from pyramid levels
  // The wide levels are only a handful of texels across: read them through a
  // 3x3 tent so a single very bright source spreads as a smooth round tail
  // rather than bilinear blocks with straight edges across the frame.
  vec3 h = textureLod(pyramid, vUv, 1.0).rgb * 0.30
         + textureLod(pyramid, vUv, 2.0).rgb * 0.24
         + textureLod(pyramid, vUv, 3.0).rgb * 0.18
         + tent(vUv, 4.0) * 0.13
         + tent(vUv, 5.0) * 0.09
         + tent(vUv, 6.0) * 0.06;
  vec3 base = textureLod(pyramid, vUv, 0.0).rgb;
  // energy moves out of the pixel into the halo (keeps exposure honest)
  vec3 scatter = (h - base) * halo;
  vec3 extra = g + scatter;
  if (hasDrops > 0.5) {
    // Water drops on the front element refract: each shows a small flipped
    // view of the scene. Being a few cm from the pupil they are defocused
    // (less than dust: they are thick and partly self-imaging).
    vec2 bl = vec2(dropBlur / aspect, dropBlur);
    float lodD = log2(max(1.0, dropBlur * 864.0 / 2.0));
    vec4 s = textureLod(drops, vUv, lodD) * 0.4;
    for (int i = 0; i < 6; i++) {
      float t = float(i) * 1.04719755;
      s += textureLod(drops, vUv + vec2(cos(t), sin(t)) * bl * 0.6, lodD) * 0.1;
    }
    float c = s.r;
    if (c > 0.003) {
      vec2 off = (s.gb - 0.5) * 2.0 * dropOffsetMax / c;
      vec2 suv = clamp(vUv + vec2(off.x / aspect, off.y), vec2(0.001), vec2(0.999));
      vec3 refr = textureLod(pyramid, suv, 1.0 + lodD * 0.5).rgb * invExposure;
      refr *= 1.0 - 0.45 * clamp(s.a / c, 0.0, 1.0); // thick rim bends light away
      col = mix(col, refr, clamp(c * dropAmount, 0.0, 1.0));
    }
  }
  if (hasDirt > 0.5) {
    // dust on the front element is lit by bright light arriving from
    // nearby directions: a wide blur of the highlights
    // in-frame light, from moderately wide to very wide
    // (A single 2x1-texel mip level here lit half the frame, with a straight
    // edge, from one bright headlamp; the wide term is now a smooth 3x3 blur
    // of a finer level, with a soft knee instead of a hard threshold.)
    vec3 mid = textureLod(pyramid, vUv, 4.5).rgb;
    vec3 wide = vec3(0.0);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      float wgt = (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0);
      wide += textureLod(pyramid, vUv + vec2(float(i) * 0.09 / aspect, float(j) * 0.09), 5.0).rgb * wgt;
    }
    wide /= 16.0;
    vec3 lit = mid * mid / (mid + 0.35) * 0.6
             + wide * wide / (wide + 0.2) * 1.5
             + textureLod(pyramid, vec2(0.5), 12.0).rgb * 0.25;
    // the sun lights the dust even from just outside the frame
    vec2 sd = (vUv - sunUv) * vec2(aspect, 1.0);
    lit += sunTint * sunAmt * texture2D(sunVis, vec2(0.5)).r * exp(-dot(sd, sd) / 0.45);
    lit = min(lit, vec3(24.0));
    // A front-element mark spreads over the entrance pupil. Its blur changes
    // with aperture and focus travel, while grazing highlights reveal scatter.
    // Each speck sits a few cm in front of the entrance pupil, far inside
    // minimum focus, so it images as a disc shaped like the iris. Sample that
    // disc (centre, inner ring, outer ring), reading a mip level matched to
    // the spacing between taps so large blur stays smooth.
    vec2 blur = vec2(dirtBlur / aspect, dirtBlur);
    float lod = log2(max(1.0, dirtBlur * 864.0 / 3.0));
    float d = textureLod(dirt, vUv, lod).r * 0.08;
    for (int i = 0; i < 6; i++) {
      float t = float(i) * 1.04719755 + 0.5236;
      d += textureLod(dirt, vUv + vec2(cos(t), sin(t)) * blur * 0.5 * irisR(t), lod).r * (0.30 / 6.0);
    }
    for (int i = 0; i < 12; i++) {
      float t = float(i) * 0.52359878;
      d += textureLod(dirt, vUv + vec2(cos(t), sin(t)) * blur * 0.92 * irisR(t), lod).r * (0.62 / 12.0);
    }
    float deposit = d * dirtAmount;
    // Dust, grease and prints also scatter ordinary daylight, not only
    // highlights: a soft haze in the shape of the marks, lit by the scene
    // around them (shows most over darker ground and shadow), and the marks
    // absorb a little. Without this every type but water drops vanished in
    // daylight with the sun out of frame (under 1% of pixels changed).
    // (gains set by measurement: at 100% strength dusty / smudged /
    // fingerprint change 25-35% of a daylight frame by more than 4/255)
    vec3 ambient = mid * 0.55 + wide * 0.45;
    col *= 1.0 - min(deposit * 3.0, 0.6);
    extra += deposit * (lit * 0.62 + ambient * 30.0);
  }
  // global veiling glare: a fraction of total flux spread over the frame
  vec3 mean = textureLod(pyramid, vec2(0.5), 12.0).rgb;
  extra += max(mean - 0.5, 0.0) * veil * veilTint;
  // veiling glare from the sun, in frame or just outside it: light scattered
  // by element edges, the barrel and haze in the glass. Mostly a flat lift,
  // stronger on the side facing the sun.
  if (sunVeil > 0.0) {
    vec2 sv = (vUv - sunUv) * vec2(aspect, 1.0);
    extra += sunTint * sunVeil * texture2D(sunVis, vec2(0.5)).r * (0.4 + 0.6 * exp(-length(sv) / 0.55));
  }
  // the energy-conserving halo can't take away more than this pixel's own share
  vec3 o = max(col + extra * invExposure, col * (1.0 - halo));
  gl_FragColor = vec4(o, 1.0);
}
`

export interface GlareParams {
  exposure: number
  psf: Texture | null
  psfDensity: number
  psfSize: number
  glare: number // diffraction strength (fraction of energy in the spread)
  spriteFull: number
  squeeze: number
  ghostCount: number
  ghostGain: number
  ghostTints: Vector3[]
  blades: number
  bladeCurve: number
  streak: number
  streakLength: number
  streakColor: Vector3
  halo: number
  dirt: Texture | null
  dirtAmount: number
  /** water drops on the front element (refraction), or none */
  drops: Texture | null
  /** animated raindrops instead of `drops`: drawn each frame from shot time */
  rainDrops: boolean
  dropTime: number
  /** fraction of drop cells in use, 0..1 */
  dropDensity: number
  /** dust defocus radius as a fraction of frame height */
  dirtBlur: number
  /** sun position in uv (may lie outside 0..1) and its strength for lighting dirt */
  sunUv: Vector2
  sunAmt: number
  sunTint: Vector3
  veil: number
  veilTint: Vector3
  /** sun-driven veiling glare, display units (fraction of mid-grey-ish) */
  sunVeil: number
  /** off-frame sun as a ghost source: energy in pyramid units (0 = none) */
  sunGhost: Vector3
  /** relative size difference of ghosts between red and blue */
  dispersion: number
  /** sun disc angular radius as a fraction of frame height */
  sunRadius: number
  /** clouds' beam shadow map (takram atmosphereShadow), for sun visibility */
  cloudShadow: { map: Texture; matrices: Matrix4[] } | null
  /** camera position in world space */
  cameraPos: Vector3
  enabled: boolean
}

function cellGeometry(cols: number, rows: number, perCell: number): InstancedBufferGeometry {
  const quad = new PlaneGeometry(2, 2)
  const g = new InstancedBufferGeometry()
  g.index = quad.index
  g.setAttribute('position', quad.getAttribute('position'))
  const n = cols * rows * perCell
  const cells = new Float32Array(n * 2)
  const ghost = new Float32Array(n)
  let i = 0
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) for (let k = 0; k < perCell; k++) {
    cells[i * 2] = (x + 0.5) / cols
    cells[i * 2 + 1] = (y + 0.5) / rows
    ghost[i] = k
    i++
  }
  g.setAttribute('cell', new InstancedBufferAttribute(cells, 2))
  g.setAttribute('ghost', new InstancedBufferAttribute(ghost, 1))
  g.instanceCount = n
  return g
}

export class GlarePass extends Pass {
  params: GlareParams
  private pyramid: WebGLRenderTarget
  private glareTarget: WebGLRenderTarget
  private sunVisTarget: WebGLRenderTarget
  private probeMat: ShaderMaterial
  private downMat: ShaderMaterial
  private compMat: ShaderMaterial
  private rainDropMat: ShaderMaterial
  private rainDropRT: WebGLRenderTarget
  private psfMat: ShaderMaterial
  private ghostMat: ShaderMaterial
  private sunGhostMat: ShaderMaterial
  private streakMat: ShaderMaterial
  private spriteScene = new Scene()
  private spriteCam = new OrthographicCamera()
  private psfMesh: Mesh
  private ghostMesh: Mesh
  private sunGhostMesh: Mesh
  private streakMesh: Mesh
  private gridKey = ''
  private sunCellUv = new Uniform(new Vector2(0.5, 5))
  private sunCellR = new Uniform(0.02)
  private width = 1
  private height = 1

  constructor() {
    super('GlarePass')
    this.needsSwap = true
    this.params = {
      exposure: 1, psf: null, psfDensity: 0, psfSize: 256, glare: 0.04, spriteFull: 0.9, squeeze: 1,
      ghostCount: 0, ghostGain: 1, ghostTints: Array.from({ length: MAX_GHOSTS }, () => new Vector3()), blades: 9, bladeCurve: 0.5,
      streak: 0, streakLength: 0.5, streakColor: new Vector3(0.3, 0.5, 1), halo: 0.04, dirt: null, drops: null, rainDrops: false, dropTime: 0, dropDensity: 0.5, dirtAmount: 0, dirtBlur: 0, sunUv: new Vector2(0.5, 2), sunAmt: 0, sunTint: new Vector3(1, 0.95, 0.85),
      veil: 0, veilTint: new Vector3(1, 0.97, 0.92), sunVeil: 0, sunGhost: new Vector3(), dispersion: 0.03, sunRadius: 0.005, cloudShadow: null, cameraPos: new Vector3(), enabled: true,
    }
    this.pyramid = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false, generateMipmaps: true, minFilter: LinearMipmapLinearFilter, magFilter: LinearFilter })
    this.glareTarget = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter })
    this.sunVisTarget = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false })
    const common = { depthTest: false, depthWrite: false }
    this.probeMat = new ShaderMaterial({
      depthTest: false, depthWrite: false, vertexShader: fsVert, fragmentShader: probeFrag, blending: NoBlending,
      uniforms: { shadowMap: new Uniform(null), shadowMatrix: new Uniform(new Matrix4()), camPos: new Uniform(new Vector3()), hasShadow: new Uniform(0) },
    })
    this.downMat = new ShaderMaterial({ ...common, vertexShader: fsVert, fragmentShader: downFrag, blending: NoBlending, uniforms: { inputBuffer: new Uniform(null), texel: new Uniform(new Vector2()), exposure: new Uniform(1) } })
    this.compMat = new ShaderMaterial({
      ...common, vertexShader: fsVert, fragmentShader: compFrag, blending: NoBlending,
      uniforms: {
        inputBuffer: new Uniform(null), glare: new Uniform(this.glareTarget.texture), pyramid: new Uniform(this.pyramid.texture), pyrSize: new Uniform(new Vector2(1, 1)), dirt: new Uniform(null),
        invExposure: new Uniform(1), halo: new Uniform(0), dirtAmount: new Uniform(0), dirtBlur: new Uniform(0),
        sunUv: new Uniform(new Vector2()), sunAmt: new Uniform(0), sunTint: new Uniform(new Vector3(1, 1, 1)), aspect: new Uniform(1.78), veil: new Uniform(0), veilTint: new Uniform(new Vector3(1, 1, 1)), sunVeil: new Uniform(0), sunVis: new Uniform(this.sunVisTarget.texture), hasDirt: new Uniform(0), drops: new Uniform(null), hasDrops: new Uniform(0), dropBlur: new Uniform(0), dropAmount: new Uniform(0), dropOffsetMax: new Uniform(DROP_OFFSET_MAX), dirtBlades: new Uniform(9), dirtBladeCurve: new Uniform(0.5),
      },
    })
    const srcU = (): Record<string, Uniform> => ({ hdrRestore: new Uniform(25), sunCellUv: this.sunCellUv, sunCellR: this.sunCellR, src: new Uniform(this.pyramid.texture), aspect: new Uniform(1.78), cellArea2: new Uniform(new Vector2()) })
    this.psfMat = new ShaderMaterial({
      ...common, vertexShader: psfVert, fragmentShader: psfFrag, blending: AdditiveBlending, transparent: true,
      uniforms: { ...srcU(), threshold: new Uniform(2), spriteFull: new Uniform(0.9), squeeze: new Uniform(1), psf: new Uniform(null), gain: new Uniform(0) },
    })
    this.ghostMat = new ShaderMaterial({
      ...common, vertexShader: ghostVert, fragmentShader: ghostFrag, blending: AdditiveBlending, transparent: true,
      uniforms: {
        ...srcU(), squeeze: new Uniform(1), ghostCount: new Uniform(0), ghostGain: new Uniform(1),
        ghostPos: new Uniform(new Array(MAX_GHOSTS).fill(0)), ghostSize: new Uniform(new Array(MAX_GHOSTS).fill(0.1)),
        ghostTint: new Uniform(Array.from({ length: MAX_GHOSTS }, () => new Vector3())), blades: new Uniform(9), bladeCurve: new Uniform(0.5), rotation: new Uniform(0.3),
        dispersion: new Uniform(0.03), useSun: new Uniform(0), sunVis: new Uniform(this.sunVisTarget.texture), sunCell: new Uniform(new Vector2(0.5, 2)), sunColor: new Uniform(new Vector3()),
      },
    })
    // same shader and uniforms, but one source: the sun just outside the frame
    this.sunGhostMat = new ShaderMaterial({
      ...common, vertexShader: ghostVert, fragmentShader: ghostFrag, blending: AdditiveBlending, transparent: true,
      uniforms: { ...this.ghostMat.uniforms, useSun: new Uniform(1) },
    })
    this.streakMat = new ShaderMaterial({
      ...common, vertexShader: streakVert, fragmentShader: streakFrag, blending: AdditiveBlending, transparent: true,
      uniforms: { ...srcU(), streakLen: new Uniform(0.5), streakGain: new Uniform(0), streakColor: new Uniform(new Color()) },
    })
    // deterministic ghost layout (positions along the axis, sizes)
    const pos: number[] = [], size: number[] = []
    for (let i = 0; i < MAX_GHOSTS; i++) {
      const h1 = fract(Math.sin(i * 12.9898 + 4.1) * 43758.5453)
      const h2 = fract(Math.sin(i * 78.233 + 1.7) * 43758.5453)
      pos.push(i % 3 === 0 ? -(0.2 + h1 * 1.3) : i % 3 === 1 ? -(1.0 + h1 * 0.9) : 0.3 + h1 * 0.9)
      size.push(0.015 + Math.pow(h2, 1.6) * 0.16)
    }
    this.ghostMat.uniforms.ghostPos.value = pos
    this.ghostMat.uniforms.ghostSize.value = size
    this.psfMesh = new Mesh(new PlaneGeometry(), this.psfMat)
    this.ghostMesh = new Mesh(new PlaneGeometry(), this.ghostMat)
    this.streakMesh = new Mesh(new PlaneGeometry(), this.streakMat)
    this.sunGhostMesh = new Mesh(cellGeometry(1, 1, MAX_GHOSTS), this.sunGhostMat)
    for (const m of [this.psfMesh, this.ghostMesh, this.streakMesh, this.sunGhostMesh]) { m.frustumCulled = false; this.spriteScene.add(m) }
    this.rainDropMat = new ShaderMaterial({
      ...common, vertexShader: fsVert, fragmentShader: rainDropFrag, blending: NoBlending,
      uniforms: { time: new Uniform(0), density: new Uniform(0.5), aspectF: new Uniform(16 / 9), offMax: new Uniform(DROP_OFFSET_MAX) },
    })
    // same size as the still droplet texture; mipmapped for the defocus reads
    this.rainDropRT = new WebGLRenderTarget(1536, 864, { depthBuffer: false, generateMipmaps: true, minFilter: LinearMipmapLinearFilter, magFilter: LinearFilter })
    this.fullscreenMaterial = this.compMat
  }

  override setSize(width: number, height: number): void {
    this.width = width
    this.height = height
    const pw = Math.max(1, Math.round(width / 4)), ph = Math.max(1, Math.round(height / 4))
    this.pyramid.setSize(pw, ph)
    ;(this.compMat.uniforms.pyrSize.value as Vector2).set(pw, ph)
    this.glareTarget.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)))
    this.downMat.uniforms.texel.value.set(1 / width, 1 / height)
    const aspect = width / height
    for (const m of [this.psfMat, this.ghostMat, this.streakMat]) m.uniforms.aspect.value = aspect
    // sprite sources: PSF from pyramid level 1 (1/8 res), ghosts & streaks from level 2 (1/16)
    const key = `${pw}x${ph}`
    if (key !== this.gridKey) {
      this.gridKey = key
      const l1 = [Math.max(1, pw >> 1), Math.max(1, ph >> 1)]
      const l2 = [Math.max(1, pw >> 2), Math.max(1, ph >> 2)]
      this.psfMesh.geometry.dispose(); this.ghostMesh.geometry.dispose(); this.streakMesh.geometry.dispose()
      this.psfMesh.geometry = cellGeometry(l1[0], l1[1], 1)
      this.ghostMesh.geometry = cellGeometry(l2[0], l2[1], MAX_GHOSTS)
      this.streakMesh.geometry = cellGeometry(l2[0], l2[1], 1)
      this.psfMat.uniforms.cellArea2.value.set(1 / l1[0], 1 / l1[1])
      this.ghostMat.uniforms.cellArea2.value.set(1 / l2[0], 1 / l2[1])
      this.streakMat.uniforms.cellArea2.value.set(1 / l2[0], 1 / l2[1])
    }
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget, outputBuffer: WebGLRenderTarget): void {
    const p = this.params
    const exposure = Math.max(p.exposure, 1e-9)
    // 1. pyramid (mips generated automatically after the render)
    this.downMat.uniforms.inputBuffer.value = inputBuffer.texture
    this.downMat.uniforms.exposure.value = exposure
    this.fullscreenMaterial = this.downMat
    renderer.setRenderTarget(this.pyramid)
    renderer.render(this.scene, this.camera)

    // sun visibility through the clouds (1x1)
    {
      const pr = this.probeMat.uniforms
      const cs = p.cloudShadow
      pr.hasShadow.value = cs != null && cs.matrices.length > 0 ? 1 : 0
      if (cs != null && cs.matrices.length > 0) {
        pr.shadowMap.value = cs.map
        ;(pr.shadowMatrix.value as Matrix4).copy(cs.matrices[0])
      }
      ;(pr.camPos.value as Vector3).copy(p.cameraPos)
      this.fullscreenMaterial = this.probeMat
      renderer.setRenderTarget(this.sunVisTarget)
      renderer.render(this.scene, this.camera)
    }

    ;(this.sunCellUv.value as Vector2).copy(p.sunUv)
    // sun disc (0.27°) in frame-height units, plus a level-2 cell
    this.sunCellR.value = p.sunRadius + 16 / Math.max(1, this.height)
    // 2. sprites into the half-res glare buffer
    const ac = renderer.autoClear
    renderer.setRenderTarget(this.glareTarget)
    renderer.setClearColor(0x000000, 0)
    renderer.clear(true, false, false)
    if (p.enabled) {
      renderer.autoClear = false
      const gw = this.glareTarget.width, gh = this.glareTarget.height
      // PSF: value per glare pixel = srcColour * srcCellPixels * density * (texels per pixel)
      const l1w = Math.max(1, this.pyramid.width >> 1), l1h = Math.max(1, this.pyramid.height >> 1)
      const srcCellPx = (gw / l1w) * (gh / l1h)
      const spritePx = p.spriteFull * gh
      const texPerPx = (p.psfSize / spritePx) ** 2
      const pu = this.psfMat.uniforms
      pu.psf.value = p.psf
      pu.gain.value = p.psf == null ? 0 : p.glare * p.psfDensity * srcCellPx * texPerPx / Math.max(p.squeeze, 1)
      pu.spriteFull.value = p.spriteFull
      pu.squeeze.value = p.squeeze
      // threshold: sprites only where the spread would be visible (> ~0.5% of mid-grey)
      pu.threshold.value = Math.max(1.2, 0.004 / Math.max(pu.gain.value as number, 1e-9))
      this.psfMesh.visible = p.psf != null && p.glare > 0
      const gu = this.ghostMat.uniforms
      gu.ghostCount.value = p.ghostCount
      gu.ghostGain.value = p.ghostGain
      gu.squeeze.value = p.squeeze
      gu.blades.value = p.blades
      gu.bladeCurve.value = p.bladeCurve
      const tints = gu.ghostTint.value as Vector3[]
      for (let i = 0; i < MAX_GHOSTS; i++) tints[i].copy(p.ghostTints[i] ?? tints[i])
      this.ghostMesh.visible = p.ghostCount > 0 && p.ghostGain > 0
      gu.dispersion.value = p.dispersion
      ;(gu.sunCell.value as Vector2).copy(p.sunUv)
      ;(gu.sunColor.value as Vector3).copy(p.sunGhost)
      this.sunGhostMesh.visible = this.ghostMesh.visible && p.sunGhost.x + p.sunGhost.y + p.sunGhost.z > 0
      const su = this.streakMat.uniforms
      su.streakLen.value = p.streakLength
      su.streakGain.value = p.streak
      ;(su.streakColor.value as Color).setRGB(p.streakColor.x, p.streakColor.y, p.streakColor.z)
      this.streakMesh.visible = p.streak > 0
      renderer.render(this.spriteScene, this.spriteCam)
      renderer.autoClear = ac
    }

    // 3. composite
    const cu = this.compMat.uniforms
    cu.inputBuffer.value = inputBuffer.texture
    cu.invExposure.value = 1 / exposure
    cu.halo.value = p.enabled ? p.halo : 0
    cu.dirt.value = p.dirt
    cu.hasDirt.value = p.enabled && p.dirt != null && p.dirtAmount > 0 ? 1 : 0
    cu.dirtAmount.value = p.dirtAmount
    let drops = p.drops
    if (p.rainDrops && p.enabled && p.dirtAmount > 0) {
      const du = this.rainDropMat.uniforms
      du.time.value = p.dropTime
      du.density.value = p.dropDensity
      du.aspectF.value = this.glareTarget.width / Math.max(1, this.glareTarget.height)
      this.fullscreenMaterial = this.rainDropMat
      renderer.setRenderTarget(this.rainDropRT)
      renderer.render(this.scene, this.camera)
      drops = this.rainDropRT.texture
    }
    cu.drops.value = drops
    cu.hasDrops.value = p.enabled && drops != null && p.dirtAmount > 0 ? 1 : 0
    cu.dropBlur.value = p.dirtBlur * 0.3
    cu.dropAmount.value = Math.min(1, p.dirtAmount)
    cu.dirtBlur.value = p.dirtBlur
    cu.dirtBlades.value = p.blades
    cu.dirtBladeCurve.value = p.bladeCurve
    ;(cu.sunUv.value as Vector2).copy(p.sunUv)
    cu.sunAmt.value = p.sunAmt
    ;(cu.sunTint.value as Vector3).copy(p.sunTint)
    cu.aspect.value = this.glareTarget.width / Math.max(1, this.glareTarget.height)
    cu.veil.value = p.enabled ? p.veil : 0
    cu.veilTint.value = p.veilTint
    cu.sunVeil.value = p.enabled ? p.sunVeil : 0
    this.fullscreenMaterial = this.compMat
    renderer.setRenderTarget(this.renderToScreen ? null : outputBuffer)
    renderer.render(this.scene, this.camera)
  }

  override dispose(): void {
    super.dispose()
    this.pyramid.dispose()
    this.glareTarget.dispose()
    this.sunVisTarget.dispose()
    this.rainDropRT.dispose()
    this.rainDropMat.dispose()
    this.probeMat.dispose()
    for (const m of [this.downMat, this.compMat, this.psfMat, this.ghostMat, this.sunGhostMat, this.streakMat]) m.dispose()
    for (const m of [this.psfMesh, this.ghostMesh, this.streakMesh, this.sunGhostMesh]) m.geometry.dispose()
  }

  get size(): [number, number] { return [this.width, this.height] }
}

function fract(x: number): number { return x - Math.floor(x) }
