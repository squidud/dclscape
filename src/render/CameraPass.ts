// The "camera body" stage. Runs last and turns scene radiance into an image
// the way a real lens + sensor would:
//
// Stage A (linear light): lens distortion & anamorphic mumps, diffraction
//   softening, lateral chromatic aberration, optical vignetting, halation,
//   precipitation, exposure, white balance. (Glare, ghosts and dirt live in
//   GlarePass.)  In export this stage is accumulated across sub-frames for true
//   shutter-angle motion blur.
// Stage B (encode): sensor grain, sharpening, then either a display
//   transform (AgX / ACES / soft filmic / a real camera's own colour -> sRGB) or a camera log encoding.

import { Pass } from 'postprocessing'
import {
  AddEquation,
  CustomBlending,
  OneFactor,
  FloatType,
  HalfFloatType,
  LinearFilter,
  Matrix3,
  NoBlending,
  ShaderMaterial,
  Uniform,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type WebGLRenderer,
} from 'three'

import { LOG_GLSL } from '../lib/color'

const vertexShader = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }
`

const stageA = /* glsl */ `
uniform sampler2D inputBuffer;
uniform float exposure;
uniform vec3 wbGains;
uniform float aspect;
uniform float distortion;
uniform float mumps;
uniform float lensFill; // scene rendered this much wider than the frame (lensFill())
uniform float ca;
uniform float vignette;
uniform float lensContrast;
uniform float halation;
uniform float weight;
uniform float fieldParity;
uniform float fieldLines; // interlaced line raster (e.g. 480), 0 = progressive
uniform int raw; // debug preview: pass the buffer through untouched
uniform float time;
uniform vec2 rsSkew; // rolling shutter: uv shift between top and bottom rows
uniform float diffBlur; // Airy-disc radius in pixels (diffraction softening)
uniform vec2 texelA;
// weather
uniform float rain;
uniform float snow;
uniform float wind;
varying vec2 vUv;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec2 distort(vec2 uv, float k) {
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);
  float r2 = dot(p, p);
  // barrel (+) / pincushion (-) with a mustache term
  vec2 q = p * (1.0 + k * 0.12 * r2 - k * 0.03 * r2 * r2);
  // anamorphic mumps: vertical stretch growing toward the frame edges
  q.y *= 1.0 + mumps * 0.08 * (p.x * p.x);
  return q / lensFill / vec2(aspect, 1.0) + 0.5;
}

// NaN by its bits: Windows' shader compiler may drop isnan() as 'never true' (warning X3577)
vec3 sanitize(vec3 c) { if (any(greaterThan(floatBitsToUint(c) & uvec3(0x7fffffffu), uvec3(0x7f800000u)))) return vec3(0.0); return min(max(c, vec3(0.0)), vec3(60000.0)); }
vec3 sampleScene(vec2 uv) {
  return sanitize(texture2D(inputBuffer, clamp(uv, vec2(0.0005), vec2(0.9995))).rgb);
}

vec3 sampleSoft(vec2 uv) {
  if (diffBlur < 0.35) return sampleScene(uv);
  // Airy core approximated by a gaussian of matching width
  vec2 o = texelA * diffBlur * 0.6;
  vec3 c = sampleScene(uv) * 0.36;
  c += (sampleScene(uv + vec2(o.x, 0.0)) + sampleScene(uv - vec2(o.x, 0.0)) + sampleScene(uv + vec2(0.0, o.y)) + sampleScene(uv - vec2(0.0, o.y))) * 0.11;
  c += (sampleScene(uv + o) + sampleScene(uv - o) + sampleScene(uv + vec2(o.x, -o.y)) + sampleScene(uv - vec2(o.x, -o.y))) * 0.05;
  return c;
}

void main() {
  // interlaced export: each field keeps only its own lines of the camera's raster (top line = 0)
  if (fieldParity >= 0.0 && mod(floor((1.0 - vUv.y) * fieldLines), 2.0) != fieldParity) discard;
  if (raw == 1) { gl_FragColor = vec4(sanitize(texture2D(inputBuffer, vUv).rgb) * weight, weight); return; }
  // rolling shutter: rows are read top→bottom, so later rows see the
  // camera rotated further (skew on pans, squash/stretch on tilts)
  vec2 rsUv = vUv + rsSkew * (0.5 - vUv.y);
  vec2 uv = distort(rsUv, distortion);
  // lateral CA: R and B sampled at slightly different radial scales
  vec2 c = uv - 0.5;
  float caAmt = ca * 0.004;
  vec3 col;
  col.r = sampleSoft(0.5 + c * (1.0 + caAmt)).r;
  col.g = sampleSoft(uv).g;
  col.b = sampleSoft(0.5 + c * (1.0 - caAmt)).b;

  // halation: red-orange glow bleeding from bright areas (cheap 8-tap)
  if (halation > 0.0) {
    vec3 h = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.785398;
      h += sampleScene(uv + vec2(cos(a), sin(a)) * vec2(1.0 / aspect, 1.0) * 0.006);
    }
    h /= 8.0;
    float hl = max(lum(h) * exposure - 0.8, 0.0);
    col += vec3(1.0, 0.35, 0.12) * hl * halation * 0.25 / max(exposure, 1e-6);
  }

  // lens contrast (veiling flare floor / micro-contrast)
  float avg = lum(sampleScene(vec2(0.5)));
  float lowCon = max(-lensContrast, 0.0) * 0.08;
  col = col * (1.0 - lowCon) + avg * lowCon;

  // optical vignetting (cos^4-ish falloff)
  vec2 vp = (vUv - 0.5) * vec2(aspect, 1.0) / (0.5 * sqrt(aspect * aspect + 1.0));
  float vig = mix(1.0, pow(max(1.0 - dot(vp, vp) * 0.5, 0.0), 2.2), vignette);
  col *= vig;

  col *= exposure * wbGains;
  gl_FragColor = vec4(max(col, 0.0) * weight, weight);
}
`

const stageB = /* glsl */ `
#include <tonemapping_pars_fragment>
uniform sampler2D accumBuffer;
uniform sampler2D focusBuffer;
uniform vec4 peakOptics;
uniform float peakFill;
uniform vec2 peakSkew;
uniform float peakScale; // delivery pixels per preview pixel
uniform vec2 texelSize;
uniform int mode; // 0 display, 1 log
uniform int curve;
uniform int transform; // 0 agx, 1 aces, 2 soft, 3 the camera's own colour
uniform vec4 look[18];
uniform mat3 gamut;
uniform float grain;
uniform float grainSize;
uniform float sharpen;
uniform float time;
uniform float dynamicRange;
uniform bool srgbOut;
uniform int rawB;
uniform int overlay; // 0 none, 1 false colour, 2 zebras, 3 focus peaking
uniform int medium; // 0 digital, 1 B&W reversal, 2 composite tape, 3 ENG tape
// consumer in-camera processing / delivery codec
uniform float codecOn;
uniform float codecComp;
uniform float codecNR;
uniform float codecSharp;
uniform float codec420;
uniform float codecPunch;
uniform float codecBlock; // macroblock size in output px
uniform float exposureRef; // scene value of 18% grey after exposure (1 = normal)
varying vec2 vUv;
${LOG_GLSL}

float hash3(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }

uniform sampler2D prevBuffer;
uniform float interlace; // live preview: line count of the interlaced raster, 0 = off
bool earlierField = false;
vec3 readAcc(vec2 uv) {
  // interlaced video: alternate lines were exposed one field (1/59.94 s) apart,
  // so anything moving combs while static detail stays whole
  vec4 a = earlierField ? texture2D(prevBuffer, uv) : texture2D(accumBuffer, uv);
  return a.rgb / max(a.a, 1e-6);
}

vec3 softFilmic(vec3 x) {
  // gentle Reinhard-Hable mix that keeps saturation
  vec3 a = x * (1.0 + x / 16.0) / (1.0 + x);
  return a;
}

float srgbEnc(float c) { return c <= 0.0031308 ? 12.92 * c : 1.055 * pow(c, 1.0 / 2.4) - 0.055; }

vec3 falseColour(float stops) {
  // exposure-relative false colour (stops from 18% grey), ARRI-style bands
  if (stops < -6.0) return vec3(0.45, 0.0, 0.6);
  if (stops < -4.5) return vec3(0.1, 0.3, 0.95);
  if (stops < -2.5) return vec3(0.25);
  if (stops < -0.4) return vec3(0.42);
  if (stops < 0.4) return vec3(0.15, 0.8, 0.2);
  if (stops < 0.9) return vec3(0.6);
  if (stops < 1.6) return vec3(0.95, 0.55, 0.7);
  if (stops < 4.0) return vec3(0.82);
  if (stops < 5.2) return vec3(1.0, 0.9, 0.1);
  return vec3(1.0, 0.1, 0.1);
}
float lumA(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// --- a real camera's own colour (src/lib/looks.ts) ---
float lookKnot(int i) { return dot(look[3 + i / 4], vec4(equal(ivec4(i - (i / 4) * 4), ivec4(0, 1, 2, 3)))); }
float lookStop(int i) { return i == 0 ? -9.0 : i == 1 ? -7.0 : i == 11 ? look[0].w : float(i) - 7.5; }
// (the four knots around v are read once each: read again wherever they are used, they made this pass the slowest of
// all to build)
float lookCurve(float v) {
  float x = clamp(log2(max(v, 1e-6) / 0.18), -9.0, look[0].w);
  int i = x < -7.0 ? 0 : x >= 2.5 ? 10 : min(9, int(floor(x + 5.5)) + 2);
  if (x >= -7.0 && x < -5.5) i = 1;
  int before = max(i - 1, 0), after = min(i + 2, 11);
  vec4 K = vec4(lookKnot(before), lookKnot(i), lookKnot(i + 1), lookKnot(after));
  vec4 X = vec4(lookStop(before), lookStop(i), lookStop(i + 1), lookStop(after));
  float h = X.z - X.y, t = (x - X.y) / h, d = (K.z - K.y) / h;
  float a = i == 0 ? 1.0 : X.y - X.x, b = i == 10 ? 1.0 : X.w - X.z;
  float s0 = i == 0 ? d : ((K.y - K.x) / a * h + d * a) / (a + h);
  float s1 = i == 10 ? d : (d * b + (K.w - K.z) / b * h) / (h + b);
  float t2 = t * t, t3 = t2 * t;
  float s = (2.0 * t3 - 3.0 * t2 + 1.0) * K.y + (t3 - 2.0 * t2 + t) * h * s0
          + (3.0 * t2 - 2.0 * t3) * K.z + (t3 - t2) * h * s1;
  s = clamp(s, 0.0, 1.0);
  return s <= 0.04045 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4);
}
vec3 cameraLook(vec3 c) {
  vec3 m = max(vec3(dot(look[0].xyz, c), dot(look[1].xyz, c), dot(look[2].xyz, c)), 0.0);
  vec3 o = vec3(lookCurve(m.r), lookCurve(m.g), lookCurve(m.b));
  vec3 e = pow(max(vec3(dot(o, vec3(0.4122214708, 0.5363325363, 0.0514459929)), dot(o, vec3(0.2119034982, 0.6806995451, 0.1073969566)), dot(o, vec3(0.0883024619, 0.2817188376, 0.6299787005))), 0.0), vec3(1.0 / 3.0));
  vec3 L = vec3(dot(e, vec3(0.2104542553, 0.793617785, -0.0040720468)), dot(e, vec3(1.9779984951, -2.428592205, 0.4505937099)), dot(e, vec3(0.0259040371, 0.7827717662, -0.808675766)));
  float C = length(L.yz);
  if (C < 1e-5) return o;
  float a = atan(L.z, L.y);
  float h = a / 6.28318530718 * 12.0;
  float hf = floor(h), f = h - hf;
  f = f * f * (3.0 - 2.0 * f);
  int k = int(mod(hf + 24.0, 12.0));
  vec3 v = mix(look[6 + k].xyz, look[6 + (k == 11 ? 0 : k + 1)].xyz, f);
  float w = clamp(C / 0.04, 0.0, 1.0);
  a += v.x * w;
  float C2 = C * exp(v.y * w);
  vec3 q = vec3(L.x + v.z * C, C2 * cos(a), C2 * sin(a));
  e = vec3(q.x + 0.3963377774 * q.y + 0.2158037573 * q.z, q.x - 0.1055613458 * q.y - 0.0638541728 * q.z, q.x - 0.0894841775 * q.y - 1.291485548 * q.z);
  e = e * e * e;
  return clamp(vec3(dot(e, vec3(4.0767416621, -3.3077115913, 0.2309699292)), dot(e, vec3(-1.2684380046, 2.6097574011, -0.3413193965)), dot(e, vec3(-0.0041960863, -0.7034186147, 1.707614701))), 0.0, 1.0);
}
vec3 toDisplay(vec3 c) {
  if (transform == 3) return cameraLook(c);
  if (transform == 0) return AgXToneMapping(c);
  if (transform == 1) return ACESFilmicToneMapping(c);
  return clamp(softFilmic(c * 1.2), 0.0, 1.0);
}
vec3 readAt(vec2 px) { return readAcc((px + 0.5) * texelSize); }

void main() {
  if (interlace > 0.0) earlierField = mod(floor((1.0 - vUv.y) * interlace), 2.0) < 0.5;
  vec3 c = readAcc(vUv);
  if (rawB == 1) {
    vec3 o = clamp(c, 0.0, 1.0);
    gl_FragColor = vec4(srgbOut ? vec3(srgbEnc(o.r), srgbEnc(o.g), srgbEnc(o.b)) : o, 1.0);
    return;
  }
  vec3 scene = c;
  // unsharp mask (sensor/OLPF sharpening)
  if (sharpen > 0.0) {
    vec3 b = (readAcc(vUv + vec2(texelSize.x, 0.0)) + readAcc(vUv - vec2(texelSize.x, 0.0)) +
              readAcc(vUv + vec2(0.0, texelSize.y)) + readAcc(vUv - vec2(0.0, texelSize.y))) * 0.25;
    // ratio (log-domain) unsharp mask: no negative halos next to the sun
    vec3 r = log((c + 1e-4) / (b + 1e-4));
    c = c * exp(clamp(r * sharpen * 0.8, -0.35, 0.35));
  }
  // sensor highlight clip with soft shoulder at the body's dynamic range
  float clipLevel = 0.18 * pow(2.0, dynamicRange * 0.45);
  c = clipLevel * (1.0 - exp(-c / clipLevel));
  // photon + read noise: stronger in shadows, scaled by ISO gain
  // tape/ENG bodies get video noise after the transfer curve instead (below)
  if (grain > 0.0 && (medium < 2 || mode == 1)) {
    // Sensor noise model: per-photosite shot noise (variance ∝ signal) +
    // read noise floor, generated per Bayer channel and then demosaiced
    // (the 2x2 blend correlates chroma like a real debayer), with blue/red
    // noisier because of their white-balance gain.
    vec2 g = floor(gl_FragCoord.xy / grainSize);
    float tt = floor(time * 240.0);
    vec3 n = vec3(0.0);
    for (int k = 0; k < 4; k++) {
      vec2 o = vec2(float(k & 1), float(k >> 1));
      vec3 h = vec3(hash3(vec3(g + o, tt)), hash3(vec3(g + o + 37.0, tt)), hash3(vec3(g + o + 71.0, tt))) - 0.5;
      n += h * (k == 0 ? 0.55 : 0.15);
    }
    n *= 3.4; // ~unit variance
    vec3 sigma = grain * sqrt(0.00004 + 0.0025 * max(c, 0.0)) * vec3(1.15, 1.0, 1.35);
    c = max(c + n * sigma, 0.0);
  }
  bool codec = codecOn > 0.5 && mode == 0;
  vec2 px = floor(gl_FragCoord.xy);
  float flatness = 1.0;
  if (codec) {
    // 1. temporal/spatial noise reduction: edge-aware blend toward the
    //    clean neighbourhood -> removes grain and fine texture ("waxy")
    vec3 nb = (readAt(px + vec2(1.0, 0.0)) + readAt(px - vec2(1.0, 0.0)) + readAt(px + vec2(0.0, 1.0)) + readAt(px - vec2(0.0, 1.0))
             + readAt(px + vec2(2.0, 1.0)) + readAt(px - vec2(2.0, 1.0)) + readAt(px + vec2(1.0, -2.0)) + readAt(px - vec2(1.0, -2.0))) / 8.0;
    float diff = abs(log2((lumA(scene) + 1e-4) / (lumA(nb) + 1e-4)));
    c = mix(c, nb, codecNR * smoothstep(0.5, 0.05, diff));
    // 2. 4:2:0 chroma: colour is shared by each 2x2 block
    if (codec420 > 0.5) {
      vec2 b0 = floor(px / 2.0) * 2.0;
      vec3 bc = (readAt(b0) + readAt(b0 + vec2(1.0, 0.0)) + readAt(b0 + vec2(0.0, 1.0)) + readAt(b0 + vec2(1.0, 1.0))) * 0.25;
      c = max(lumA(c), 0.0) * bc / max(lumA(bc), 1e-5);
    }
    // 3. starved bitrate: flatness macroblocks lose their AC detail (become a
    //    smooth bilinear of the block corners), DC steps between blocks
    if (codecComp > 0.0) {
      float B = codecBlock;
      vec2 o0 = floor(px / B) * B;
      vec3 c00 = readAt(o0), c10 = readAt(o0 + vec2(B - 1.0, 0.0)), c01 = readAt(o0 + vec2(0.0, B - 1.0)), c11 = readAt(o0 + vec2(B - 1.0));
      vec2 f = (px - o0) / max(B - 1.0, 1.0);
      vec3 bil = mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
      vec3 mean = (c00 + c10 + c01 + c11) * 0.25;
      float var = 0.0;
      var += abs(log2((lumA(c00) + 1e-4) / (lumA(mean) + 1e-4)));
      var += abs(log2((lumA(c11) + 1e-4) / (lumA(mean) + 1e-4)));
      var += abs(log2((lumA(c10) + 1e-4) / (lumA(mean) + 1e-4)));
      var += abs(log2((lumA(c01) + 1e-4) / (lumA(mean) + 1e-4)));
      flatness = smoothstep(0.9, 0.1, var);
      c = mix(c, bil, codecComp * flatness * 0.85);
      // mosquito noise around detail inside busy blocks
      float mq = (hash3(vec3(px, floor(time * 24.0))) - 0.5) * codecComp * (1.0 - flatness) * 0.12;
      c *= 1.0 + mq;
    }
  }
  if (medium == 1) {
    float mono = dot(c, vec3(0.24, 0.67, 0.09));
    c = vec3(max(0.0, mono - 0.009) * 1.12);
  } else if (medium == 3 && mode == 0) {
    // 2009 HD news camera (2/3" 3-CCD, 1080i, 1440x1080 XDCAM/HDCAM): crisp,
    // slightly undersampled horizontally, 4:2:0 chroma. Fields are woven by
    // the interlace path (fieldLines 1080), so motion combs.
    vec2 hx = vec2(0.5 / 1440.0, 0.0);
    vec3 l3 = c * 0.5 + (readAcc(vUv + hx) + readAcc(vUv - hx)) * 0.25;
    vec2 cx = vec2(1.0 / 960.0, 0.0);
    vec3 ch = c * 0.5 + (readAcc(vUv + cx) + readAcc(vUv - cx)) * 0.25;
    c = max(vec3(lumA(l3)) + (ch - lumA(ch)) * 1.08, vec3(0.0));
    // CCD vertical smear: charge from an overexposed point (the sun, a
    // floodlight) bleeds along its whole column during readout, a bright
    // vertical line through the frame, the signature of CCD news footage
    float sm = 0.0;
    for (int k = 0; k < 64; k++) {
      vec3 s = readAcc(vec2(vUv.x, (float(k) + 0.5) / 64.0));
      sm += max(lumA(s) - clipLevel * 4.0, 0.0); // only far-overexposed cores, not their glow
    }
    // a column through the sun reads as a bright streak, short of clipped white
    c += vec3(0.95, 0.97, 1.0) * clipLevel * 0.09 * (1.0 - exp(-sm / 64.0 * 0.05 / clipLevel));
  } else if (medium == 2 && mode == 0) {
    // Standard-definition composite video, as it looks transferred to
    // progressive today. Resolution, not noise, is what reads as "tape":
    // about 340 lines of usable detail, luma bandwidth ~3 MHz, colour far
    // softer (~0.5 MHz) and offset a touch to the right.
    bool composite = true;
    // composite tape: tiny per-line timebase wobble (ENG decks had a TBC: none)
    float line = floor((1.0 - vUv.y) * 480.0);
    float wob = composite ? (hash3(vec3(line, floor(time * 29.97), 17.0)) - 0.5) * 0.0004 : 0.0;
    vec2 uv = vUv + vec2(wob, 0.0);
    float lw = composite ? 1.0 / 330.0 : 1.0 / 470.0; // luma sample width (fraction of frame width)
    float vh = 1.0 / 340.0;                            // vertical: effective lines after deinterlacing
    vec3 acc = vec3(0.0);
    float wsum = 0.0;
    for (int j = -1; j <= 1; j++) {
      for (int i = -3; i <= 3; i++) {
        float w = (4.0 - abs(float(i))) * (2.0 - abs(float(j)));
        acc += readAcc(uv + vec2(float(i) * lw * 0.5, float(j) * vh * 0.5)) * w;
        wsum += w;
      }
    }
    float y = lumA(acc / wsum);
    float cw = composite ? 1.0 / 70.0 : 1.0 / 220.0;   // chroma sample width
    vec2 cShift = vec2(composite ? 1.0 / 500.0 : 0.0, 0.0);
    vec3 ch = vec3(0.0);
    float cs = 0.0;
    for (int i = -4; i <= 4; i++) {
      float w = 5.0 - abs(float(i));
      ch += readAcc(uv - cShift + vec2(float(i) * cw * 0.25, 0.0)) * w;
      cs += w;
    }
    ch /= cs;
    // composite tape loses a little saturation; component ENG keeps it
    vec3 chromaPart = (ch - lumA(ch)) * (composite ? 0.85 : 1.0);
    c = max(vec3(y) + chromaPart, vec3(0.0));
  }
  vec3 o;
  if (mode == 1) {
    o = encodeLog(max(gamut * c, vec3(-0.05)), curve);
  } else {
    o = toDisplay(c);
    if (codec) {
      // 4. in-camera oversharpening (halos on edges)
      if (codecSharp > 0.0) {
        vec3 bl = toDisplay((readAt(px + vec2(2.0, 0.0)) + readAt(px - vec2(2.0, 0.0)) + readAt(px + vec2(0.0, 2.0)) + readAt(px - vec2(0.0, 2.0))) * 0.25);
        o = clamp(o + (o - bl) * codecSharp * 1.4, 0.0, 1.0);
      }
      // 5. consumer "auto" tone: punchy contrast & saturation, crushed blacks
      if (codecPunch > 0.0) {
        float l = lumA(o);
        o = mix(vec3(l), o, 1.0 + codecPunch * 0.45);
        o = clamp((o - 0.04 * codecPunch) / (1.0 - 0.08 * codecPunch), 0.0, 1.0);
        o = mix(o, o * o * (3.0 - 2.0 * o), codecPunch * 0.5);
      }
    }
    if (srgbOut) o = vec3(srgbEnc(o.r), srgbEnc(o.g), srgbEnc(o.b));
    if (medium == 3) {
      // Camera detail (aperture) correction: broadcast cameras sharpen in
      // the video domain, leaving thin light/dark outlines on hard edges;
      // coring keeps it off fine noise and texture
      vec3 bl = toDisplay((readAt(px + vec2(1.5, 0.0)) + readAt(px - vec2(1.5, 0.0)) + readAt(px + vec2(0.0, 1.5)) + readAt(px - vec2(0.0, 1.5))) * 0.25);
      vec3 d = o - bl;
      float core = smoothstep(0.035, 0.11, abs(lumA(d)));
      o = clamp(o + d * core * 0.7, 0.0, 1.0);
      // fine CCD noise, new each field, mostly in the shadows; rises with gain
      float fld = floor(time * 59.94);
      float n = hash3(vec3(floor(vUv * vec2(1440.0, 1080.0)), fld)) - 0.5;
      o = clamp(o + n * (1.0 - 0.7 * smoothstep(0.15, 0.7, lumA(o))) * min(grain, 2.0) * 0.012, 0.0, 1.0);
    } else if (medium == 2) {
      // Video noise, added to the signal after the transfer curve. Tape noise is
      // band-limited like the signal, so it runs in short horizontal streaks
      // rather than per-pixel speckle, and shows mostly in flat, darker areas.
      // Kept faint: a well-exposed SD frame is clean; it rises with gain (ISO).
      bool composite = true;
      float row = floor((1.0 - vUv.y) * 480.0);
      float tf = floor(time * 29.97);
      float nx = vUv.x * (composite ? 330.0 : 470.0);
      float n0 = hash3(vec3(floor(nx), row, tf)), n1 = hash3(vec3(floor(nx) + 1.0, row, tf));
      float streak = mix(n0, n1, smoothstep(0.0, 1.0, fract(nx))) - 0.5;
      float shade = 1.0 - 0.6 * smoothstep(0.2, 0.8, lumA(o));
      o = clamp(o + streak * shade * min(grain, 2.0) * (composite ? 0.010 : 0.003), 0.0, 1.0);
      if (composite) {
        // composite chroma noise: faint, low-frequency colour blotches along the line
        float cx = vUv.x * 40.0;
        vec2 cn = vec2(hash3(vec3(floor(cx), row, tf + 3.0)), hash3(vec3(floor(cx), row, tf + 7.0))) - 0.5;
        o = clamp(o + vec3(cn.x, -0.5 * (cn.x + cn.y), cn.y) * shade * min(grain, 2.0) * 0.006, 0.0, 1.0);
      }
    }
    if (codec) {
      // 6. 8-bit with coarser steps in flatness (heavily quantised) areas: banding
      float steps = mix(255.0, mix(255.0, 48.0, codecComp), flatness);
      o = floor(o * steps + 0.5) / steps;
    }
  }
  if (overlay == 1) {
    o = falseColour(log2(max(lumA(scene), 1e-6) / 0.18));
  } else if (overlay == 2) {
    float l = lumA(o);
    float stripe = step(0.5, fract((gl_FragCoord.x + gl_FragCoord.y) / 10.0));
    if (l > 0.95) o = mix(o, vec3(stripe), 0.85);
    else if (l > 0.70 && l < 0.80) o = mix(o, vec3(stripe * 0.6 + 0.2), 0.4);
  } else if (overlay == 3) {
    vec2 aspect = vec2(peakOptics.x, 1.0);
    vec2 p = (vUv + peakSkew * (0.5 - vUv.y) - 0.5) * aspect;
    float r2 = dot(p, p);
    vec2 q = p * (1.0 + peakOptics.y * 0.12 * r2 - peakOptics.y * 0.03 * r2 * r2);
    q.y *= 1.0 + peakOptics.z * 0.08 * p.x * p.x;
    vec2 uv = q / peakFill / aspect + 0.5;
    vec4 c0 = texture2D(focusBuffer, uv);
    vec4 l = texture2D(focusBuffer, uv - vec2(texelSize.x, 0.0));
    vec4 r = texture2D(focusBuffer, uv + vec2(texelSize.x, 0.0));
    vec4 b = texture2D(focusBuffer, uv - vec2(0.0, texelSize.y));
    vec4 t = texture2D(focusBuffer, uv + vec2(0.0, texelSize.y));
    // Peak on original scene detail, restricted by the lens's circle of confusion.
    // Dirt, bloom, grain and sharpening are downstream of this buffer.
    float center = max(lumA(c0.rgb), 1e-6);
    float edge = length(vec2(lumA(r.rgb - l.rgb), lumA(t.rgb - b.rgb)));
    float contrast = edge / (center * 2.0 + peakOptics.w);
    // sharp = blur circle under ~1.5 px across in the delivered frame, not in
    // the (usually much smaller) preview, or the in-focus band reads far too deep
    float sharp = 1.0 - smoothstep(0.55, 1.1, abs(c0.a) * peakScale);
    float peak = smoothstep(0.12, 0.42, contrast) * sharp;
    o = mix(o, vec3(1.0, 0.14, 0.09), 0.85 * peak);
  }
  gl_FragColor = vec4(o, 1.0);
}
`

export interface CameraPassParams {
  exposure: number
  wbGains: Vector3
  distortion: number
  mumps: number
  /** the scene was rendered this much wider than the frame (lensFill) */
  lensFill: number
  ca: number
  vignette: number
  lensContrast: number
  halation: number
  diffBlur: number
  rsSkew: Vector2
  rain: number
  snow: number
  wind: number
  time: number
  // encode
  mode: 0 | 1
  curve: number
  transform: number
  /** the camera's own colour, packed (looks.ts packLook), for transform 3 */
  look: Float32Array
  gamut: Matrix3
  grain: number
  sharpen: number
  dynamicRange: number
  raw: boolean
  overlay: number
  medium: number
  fieldParity: number
  /** line count of an interlaced camera's raster (480 for NTSC-era video), 0 = progressive */
  fieldLines: number
  codec: { on: boolean; comp: number; nr: number; sharp: number; c420: boolean; punch: number; block: number }
}

export class CameraPass extends Pass {
  readonly materialA: ShaderMaterial
  readonly materialB: ShaderMaterial
  private tempTarget: WebGLRenderTarget
  /** the previous preview frame: the earlier field when weaving interlaced video */
  private prevTarget: WebGLRenderTarget
  /** When set, the pass accumulates stage A into this target instead. */
  accumTarget: WebGLRenderTarget | null = null
  accumWeight = 1
  /** Where the encoded output goes when not on screen (export). */
  outputTarget: WebGLRenderTarget | null = null
  params: CameraPassParams
  /** width of the delivery format, for focus peaking */
  peakOutputWidth = 1920

  constructor() {
    super('CameraPass')
    this.needsSwap = false
    this.tempTarget = new WebGLRenderTarget(1, 1, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false })
    this.prevTarget = this.tempTarget.clone()
    this.params = {
      exposure: 10, wbGains: new Vector3(1, 1, 1), distortion: 0, mumps: 0, lensFill: 1, ca: 0, vignette: 0, lensContrast: 0, halation: 0,
      diffBlur: 0, rsSkew: new Vector2(), rain: 0, snow: 0, wind: 0, time: 0,
      mode: 0, curve: 1, transform: 0, look: new Float32Array(72), gamut: new Matrix3(), grain: 0, sharpen: 0, dynamicRange: 13, raw: false, overlay: 0, medium: 0, fieldParity: -1, fieldLines: 0, codec: { on: false, comp: 0, nr: 0, sharp: 0, c420: false, punch: 0, block: 8 },
    }
    const uA: Record<string, Uniform> = { inputBuffer: new Uniform(null), weight: new Uniform(1), aspect: new Uniform(1.77), texelA: new Uniform(new Vector2()) }
    for (const [k, v] of Object.entries(this.params)) if (!(k in uA)) uA[k] = new Uniform(typeof v === 'boolean' ? (v ? 1 : 0) : v)
    this.materialA = new ShaderMaterial({ vertexShader, fragmentShader: stageA, uniforms: uA, depthTest: false, depthWrite: false, blending: NoBlending })
    this.materialB = new ShaderMaterial({
      vertexShader,
      fragmentShader: stageB,
      uniforms: {
        accumBuffer: new Uniform(this.tempTarget.texture), prevBuffer: new Uniform(this.prevTarget.texture), interlace: new Uniform(0), focusBuffer: new Uniform(null), peakOptics: new Uniform(new Vector4()), peakFill: new Uniform(1), peakSkew: new Uniform(new Vector2()), peakScale: new Uniform(1), medium: new Uniform(0),
        texelSize: new Uniform(new Vector2()), mode: new Uniform(0), curve: new Uniform(1),
        transform: new Uniform(0), look: new Uniform(this.params.look), gamut: new Uniform(new Matrix3()), grain: new Uniform(0), grainSize: new Uniform(1), sharpen: new Uniform(0),
        time: new Uniform(0), dynamicRange: new Uniform(13), srgbOut: new Uniform(true), toneMappingExposure: new Uniform(1), rawB: new Uniform(0), overlay: new Uniform(0), codecOn: new Uniform(0), codecComp: new Uniform(0), codecNR: new Uniform(0), codecSharp: new Uniform(0), codec420: new Uniform(0), codecPunch: new Uniform(0), codecBlock: new Uniform(8), exposureRef: new Uniform(1),
      },
      depthTest: false, depthWrite: false, blending: NoBlending,
    })
    this.fullscreenMaterial = this.materialA
  }

  override setSize(width: number, height: number): void {
    this.tempTarget.setSize(width, height)
    this.prevTarget.setSize(width, height)
    this.materialA.uniforms.aspect.value = width / height
    this.materialA.uniforms.texelA.value.set(1 / width, 1 / height)
    this.materialB.uniforms.texelSize.value.set(1 / width, 1 / height)
    this.materialB.uniforms.grainSize.value = Math.max(1, width / 2400)
  }

  private syncUniforms(): void {
    const uA = this.materialA.uniforms
    const p = this.params
    for (const k of Object.keys(p) as (keyof CameraPassParams)[]) {
      const u = uA[k]
      if (u == null) continue
      const v = p[k]
      u.value = typeof v === 'boolean' ? (v ? 1 : 0) : v
    }
    const uB = this.materialB.uniforms
    uB.mode.value = p.mode
    uB.curve.value = p.curve
    uB.transform.value = p.transform
    uB.look.value = p.look
    uB.gamut.value = p.gamut
    uB.grain.value = p.grain
    uB.sharpen.value = p.sharpen
    uB.time.value = p.time
    uB.dynamicRange.value = p.dynamicRange
    uB.rawB.value = p.raw ? 1 : 0
    uB.overlay.value = p.overlay
    uB.medium.value = p.medium
    uB.peakOptics.value.set(uA.aspect.value, p.distortion, p.mumps, 0.012 / Math.max(0.001, p.exposure))
    uB.peakSkew.value.copy(p.rsSkew)
    uB.peakFill.value = p.lensFill
    uB.peakScale.value = this.peakOutputWidth / Math.max(1, this.tempTarget.width)
    uB.codecOn.value = p.codec.on ? 1 : 0
    uB.codecComp.value = p.codec.comp
    uB.codecNR.value = p.codec.nr
    uB.codecSharp.value = p.codec.sharp
    uB.codec420.value = p.codec.c420 ? 1 : 0
    uB.codecPunch.value = p.codec.punch
    uB.codecBlock.value = p.codec.block
    this.materialA.uniforms.raw.value = p.raw ? 1 : 0
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    this.syncUniforms()
    this.materialA.uniforms.inputBuffer.value = inputBuffer.texture
    const accumulating = this.accumTarget != null
    // stage A
    this.fullscreenMaterial = this.materialA
    if (accumulating) {
      // plain sum: the shader already writes colour × weight. (three's
      // AdditiveBlending multiplies by source alpha = weight again, which made
      // multi-sample exports weight² — N samples came out N× too dark.)
      this.materialA.blending = CustomBlending
      this.materialA.blendEquation = AddEquation
      this.materialA.blendSrc = OneFactor
      this.materialA.blendDst = OneFactor
      this.materialA.blendEquationAlpha = AddEquation
      this.materialA.blendSrcAlpha = OneFactor
      this.materialA.blendDstAlpha = OneFactor
      this.materialA.uniforms.weight.value = this.accumWeight
      renderer.setRenderTarget(this.accumTarget)
      const ac = renderer.autoClear
      renderer.autoClear = false
      renderer.render(this.scene, this.camera)
      renderer.autoClear = ac
      this.materialA.blending = NoBlending
      return // stage B runs once via encode()
    }
    this.materialA.uniforms.weight.value = 1
    renderer.setRenderTarget(this.tempTarget)
    renderer.render(this.scene, this.camera)
    // stage B
    const weave = this.params.fieldLines > 0 && this.params.mode === 0 && !this.params.raw
    this.materialB.uniforms.accumBuffer.value = this.tempTarget.texture
    this.materialB.uniforms.prevBuffer.value = this.prevTarget.texture
    // a small preview can't show 480 lines: keep at least one pixel row per line
    this.materialB.uniforms.interlace.value = weave ? Math.min(this.params.fieldLines, this.tempTarget.height) : 0
    this.materialB.uniforms.srgbOut.value = this.outputTarget == null || this.params.mode === 0
    this.fullscreenMaterial = this.materialB
    renderer.setRenderTarget(this.outputTarget)
    renderer.render(this.scene, this.camera)
    this.fullscreenMaterial = this.materialA
    // this frame becomes the earlier field of the next one
    if (weave) {
      const t = this.tempTarget
      this.tempTarget = this.prevTarget
      this.prevTarget = t
    }
  }

  /** Encode an accumulation buffer into `target` (export path). */
  encode(renderer: WebGLRenderer, accum: WebGLRenderTarget, target: WebGLRenderTarget, srgb: boolean): void {
    this.syncUniforms()
    this.materialB.uniforms.accumBuffer.value = accum.texture
    this.materialB.uniforms.interlace.value = 0 // export weaves real fields into the accumulation
    this.materialB.uniforms.srgbOut.value = srgb
    this.fullscreenMaterial = this.materialB
    renderer.setRenderTarget(target)
    renderer.render(this.scene, this.camera)
    this.fullscreenMaterial = this.materialA
    renderer.setRenderTarget(null)
  }

  static createFloatTarget(w: number, h: number): WebGLRenderTarget {
    return new WebGLRenderTarget(w, h, { type: FloatType, depthBuffer: false })
  }

  override dispose(): void {
    super.dispose()
    this.tempTarget.dispose()
    this.prevTarget.dispose()
    this.materialA.dispose()
    this.materialB.dispose()
  }
}
