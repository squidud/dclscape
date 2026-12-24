// Port of the app's camera body (src/render/CameraPass.ts): stage A (lens and
// exposure, linear light) and stage B (sensor and encoding). Written in the
// app's GL conventions (uv and frag coords from the bottom left) and converted
// where textures are read.
//
// Differences from the app, for now:
// - stage A runs once on the frame's averaged sub-frames instead of on every
//   sub-frame. Everything in it is linear except halation, so only halation
//   differs (on moving highlights).
// - not ported: interlaced fields (an ENG camera's combing on motion), viewport overlays.

struct CamU {
  // x exposure, y aspect, z distortion, w mumps
  a0: vec4<f32>,
  // x ca, y vignette, z lensContrast, w halation
  a1: vec4<f32>,
  // xyz white balance gains, w diffraction blur (px)
  wb: vec4<f32>,
  // xy rolling-shutter skew, zw texel size
  a2: vec4<f32>,
  // gamut matrix columns (mat3); g0.w: lens overscan (the scene is rendered this much wider)
  g0: vec4<f32>,
  g1: vec4<f32>,
  g2: vec4<f32>,
  // x grain, y grainSize, z sharpen, w time
  b0: vec4<f32>,
  // x dynamicRange, y mode (0 display, 1 log), z curve, w transform (0 agx, 1 aces, 2 soft, 3 the camera's own colour)
  b1: vec4<f32>,
  // x medium, y srgb out, z width, w height
  b2: vec4<f32>,
  // in-camera codec: x on, y compression, z noise reduction, w oversharpening
  b3: vec4<f32>,
  // x 4:2:0 chroma, y punch, z macroblock size (px)
  b4: vec4<f32>,
  // a real camera's own colour (src/lib/looks.ts packLook), for transform 3
  look: array<vec4<f32>, 18>,
}

@group(0) @binding(0) var<uniform> cu: CamU;
@group(0) @binding(1) var src_tex: texture_2d<f32>;
@group(0) @binding(2) var src_smp: sampler;

@vertex fn vs_cam(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

fn gl_uv(p: vec4<f32>) -> vec2<f32> {
  return vec2<f32>(p.x / cu.b2.z, 1.0 - p.y / cu.b2.w);
}
fn tex_at(uv: vec2<f32>) -> vec4<f32> {
  return textureSampleLevel(src_tex, src_smp, vec2<f32>(uv.x, 1.0 - uv.y), 0.0);
}

// ---------------------------------------------------------------- stage A
fn lum(c: vec3<f32>) -> f32 { return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)); }
fn distort(uv: vec2<f32>, k: f32) -> vec2<f32> {
  let aspect = cu.a0.y;
  let p = (uv - 0.5) * vec2<f32>(aspect, 1.0);
  let r2 = dot(p, p);
  var q = p * (1.0 + k * 0.12 * r2 - k * 0.03 * r2 * r2);
  q.y *= 1.0 + cu.a0.w * 0.08 * (p.x * p.x);
  return q / cu.g0.w / vec2<f32>(aspect, 1.0) + 0.5;
}
fn sanitize(c: vec3<f32>) -> vec3<f32> {
  if (any(c != c)) { return vec3<f32>(0.0); }
  return min(max(c, vec3<f32>(0.0)), vec3<f32>(60000.0));
}
// the accumulation holds colour x weight and the weight sum in alpha
fn sampleScene(uv: vec2<f32>) -> vec3<f32> {
  let a = tex_at(clamp(uv, vec2<f32>(0.0005), vec2<f32>(0.9995)));
  return sanitize(a.rgb / max(a.a, 1e-6));
}
fn sampleSoft(uv: vec2<f32>) -> vec3<f32> {
  let diffBlur = cu.wb.w;
  if (diffBlur < 0.35) { return sampleScene(uv); }
  let o = cu.a2.zw * diffBlur * 0.6;
  var c = sampleScene(uv) * 0.36;
  c += (sampleScene(uv + vec2<f32>(o.x, 0.0)) + sampleScene(uv - vec2<f32>(o.x, 0.0)) + sampleScene(uv + vec2<f32>(0.0, o.y)) + sampleScene(uv - vec2<f32>(0.0, o.y))) * 0.11;
  c += (sampleScene(uv + o) + sampleScene(uv - o) + sampleScene(uv + vec2<f32>(o.x, -o.y)) + sampleScene(uv - vec2<f32>(o.x, -o.y))) * 0.05;
  return c;
}

@fragment fn fs_stage_a(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let vUv = gl_uv(pos);
  let exposure = cu.a0.x;
  let aspect = cu.a0.y;
  let rsUv = vUv + cu.a2.xy * (0.5 - vUv.y);
  let uv = distort(rsUv, cu.a0.z);
  let c = uv - 0.5;
  let caAmt = cu.a1.x * 0.004;
  var col: vec3<f32>;
  col.r = sampleSoft(0.5 + c * (1.0 + caAmt)).r;
  col.g = sampleSoft(uv).g;
  col.b = sampleSoft(0.5 + c * (1.0 - caAmt)).b;
  let halation = cu.a1.w;
  if (halation > 0.0) {
    var h = vec3<f32>(0.0);
    for (var i = 0; i < 8; i++) {
      let a = f32(i) * 0.785398;
      h += sampleScene(uv + vec2<f32>(cos(a), sin(a)) * vec2<f32>(1.0 / aspect, 1.0) * 0.006);
    }
    h /= 8.0;
    let hl = max(lum(h) * exposure - 0.8, 0.0);
    col += vec3<f32>(1.0, 0.35, 0.12) * hl * halation * 0.25 / max(exposure, 1e-6);
  }
  let avg = lum(sampleScene(vec2<f32>(0.5)));
  let lowCon = max(-cu.a1.z, 0.0) * 0.08;
  col = col * (1.0 - lowCon) + avg * lowCon;
  let vp = (vUv - 0.5) * vec2<f32>(aspect, 1.0) / (0.5 * sqrt(aspect * aspect + 1.0));
  let vig = mix(1.0, pow(max(1.0 - dot(vp, vp) * 0.5, 0.0), 2.2), cu.a1.y);
  col *= vig;
  col *= exposure * cu.wb.xyz;
  return vec4<f32>(max(col, vec3<f32>(0.0)), 1.0);
}

// ---------------------------------------------------------------- stage B
fn hash3(p_in: vec3<f32>) -> f32 {
  var p = fract(p_in * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
fn readAcc(uv: vec2<f32>) -> vec3<f32> {
  let a = tex_at(uv);
  return a.rgb / max(a.a, 1e-6);
}
// output pixel (gl_FragCoord floor)
fn readAt(px: vec2<f32>) -> vec3<f32> { return readAcc((px + 0.5) * cu.a2.zw); }
fn softFilmic(x: vec3<f32>) -> vec3<f32> { return x * (1.0 + x / 16.0) / (1.0 + x); }
fn srgbEnc(c: f32) -> f32 { return select(1.055 * pow(c, 1.0 / 2.4) - 0.055, 12.92 * c, c <= 0.0031308); }

fn RRTAndODTFit(v: vec3<f32>) -> vec3<f32> {
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
fn ACESFilmicToneMapping(color_in: vec3<f32>) -> vec3<f32> {
  let ACESInputMat = mat3x3<f32>(vec3<f32>(0.59719, 0.07600, 0.02840), vec3<f32>(0.35458, 0.90834, 0.13383), vec3<f32>(0.04823, 0.01566, 0.83777));
  let ACESOutputMat = mat3x3<f32>(vec3<f32>(1.60475, -0.10208, -0.00327), vec3<f32>(-0.53108, 1.10813, -0.07276), vec3<f32>(-0.07367, -0.00605, 1.07602));
  var color = color_in / 0.6;
  color = ACESInputMat * color;
  color = RRTAndODTFit(color);
  color = ACESOutputMat * color;
  return clamp(color, vec3<f32>(0.0), vec3<f32>(1.0));
}
fn agxDefaultContrastApprox(x: vec3<f32>) -> vec3<f32> {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
fn AgXToneMapping(color_in: vec3<f32>) -> vec3<f32> {
  let LINEAR_REC2020_TO_LINEAR_SRGB = mat3x3<f32>(vec3<f32>(1.6605, -0.1246, -0.0182), vec3<f32>(-0.5876, 1.1329, -0.1006), vec3<f32>(-0.0728, -0.0083, 1.1187));
  let LINEAR_SRGB_TO_LINEAR_REC2020 = mat3x3<f32>(vec3<f32>(0.6274, 0.0691, 0.0164), vec3<f32>(0.3293, 0.9195, 0.0880), vec3<f32>(0.0433, 0.0113, 0.8956));
  let AgXInsetMatrix = mat3x3<f32>(vec3<f32>(0.856627153315983, 0.137318972929847, 0.11189821299995), vec3<f32>(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3<f32>(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  let AgXOutsetMatrix = mat3x3<f32>(vec3<f32>(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3<f32>(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3<f32>(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  let AgxMinEv = -12.47393;
  let AgxMaxEv = 4.026069;
  var color = LINEAR_SRGB_TO_LINEAR_REC2020 * color_in;
  color = AgXInsetMatrix * color;
  color = max(color, vec3<f32>(1e-10));
  color = log2(color);
  color = (color - AgxMinEv) / (AgxMaxEv - AgxMinEv);
  color = clamp(color, vec3<f32>(0.0), vec3<f32>(1.0));
  color = agxDefaultContrastApprox(color);
  color = AgXOutsetMatrix * color;
  color = pow(max(vec3<f32>(0.0), color), vec3<f32>(2.2));
  color = LINEAR_REC2020_TO_LINEAR_SRGB * color;
  return clamp(color, vec3<f32>(0.0), vec3<f32>(1.0));
}
// --- a real camera's own colour (src/lib/looks.ts) ---
fn lookKnot(i: i32) -> f32 { return cu.look[3 + i / 4][i % 4]; }
fn lookStop(i: i32) -> f32 {
  if (i == 0) { return -9.0; }
  if (i == 1) { return -7.0; }
  if (i == 11) { return cu.look[0].w; }
  return f32(i) - 7.5;
}
fn lookSlope(i: i32) -> f32 {
  if (i == 0) { return (lookKnot(1) - lookKnot(0)) / (lookStop(1) - lookStop(0)); }
  if (i == 11) { return (lookKnot(11) - lookKnot(10)) / (lookStop(11) - lookStop(10)); }
  let a = lookStop(i) - lookStop(i - 1);
  let b = lookStop(i + 1) - lookStop(i);
  return ((lookKnot(i) - lookKnot(i - 1)) / a * b + (lookKnot(i + 1) - lookKnot(i)) / b * a) / (a + b);
}
fn lookCurve(v: f32) -> f32 {
  let x = clamp(log2(max(v, 1e-6) / 0.18), -9.0, cu.look[0].w);
  var i = min(9, i32(floor(x + 5.5)) + 2);
  if (x < -5.5) { i = 1; }
  if (x < -7.0) { i = 0; }
  if (x >= 2.5) { i = 10; }
  let h = lookStop(i + 1) - lookStop(i);
  let t = (x - lookStop(i)) / h;
  let t2 = t * t;
  let t3 = t2 * t;
  var s = (2.0 * t3 - 3.0 * t2 + 1.0) * lookKnot(i) + (t3 - 2.0 * t2 + t) * h * lookSlope(i)
          + (3.0 * t2 - 2.0 * t3) * lookKnot(i + 1) + (t3 - t2) * h * lookSlope(i + 1);
  s = clamp(s, 0.0, 1.0);
  return select(pow((s + 0.055) / 1.055, 2.4), s / 12.92, s <= 0.04045);
}
fn cameraLook(c: vec3<f32>) -> vec3<f32> {
  let m = max(vec3<f32>(dot(cu.look[0].xyz, c), dot(cu.look[1].xyz, c), dot(cu.look[2].xyz, c)), vec3<f32>(0.0));
  let o = vec3<f32>(lookCurve(m.r), lookCurve(m.g), lookCurve(m.b));
  var e = pow(max(vec3<f32>(dot(o, vec3<f32>(0.4122214708, 0.5363325363, 0.0514459929)), dot(o, vec3<f32>(0.2119034982, 0.6806995451, 0.1073969566)), dot(o, vec3<f32>(0.0883024619, 0.2817188376, 0.6299787005))), vec3<f32>(0.0)), vec3<f32>(1.0 / 3.0));
  let L = vec3<f32>(dot(e, vec3<f32>(0.2104542553, 0.793617785, -0.0040720468)), dot(e, vec3<f32>(1.9779984951, -2.428592205, 0.4505937099)), dot(e, vec3<f32>(0.0259040371, 0.7827717662, -0.808675766)));
  let C = length(L.yz);
  if (C < 1e-5) { return o; }
  var a = atan2(L.z, L.y);
  let h = a / 6.28318530718 * 12.0;
  let hf = floor(h);
  var f = h - hf;
  f = f * f * (3.0 - 2.0 * f);
  let k = i32(hf + 24.0) % 12;
  let v = mix(cu.look[6 + k].xyz, cu.look[6 + (k + 1) % 12].xyz, f);
  let w = clamp(C / 0.04, 0.0, 1.0);
  a += v.x * w;
  let C2 = C * exp(v.y * w);
  let q = vec3<f32>(L.x + v.z * C, C2 * cos(a), C2 * sin(a));
  e = vec3<f32>(q.x + 0.3963377774 * q.y + 0.2158037573 * q.z, q.x - 0.1055613458 * q.y - 0.0638541728 * q.z, q.x - 0.0894841775 * q.y - 1.291485548 * q.z);
  e = e * e * e;
  return clamp(vec3<f32>(dot(e, vec3<f32>(4.0767416621, -3.3077115913, 0.2309699292)), dot(e, vec3<f32>(-1.2684380046, 2.6097574011, -0.3413193965)), dot(e, vec3<f32>(-0.0041960863, -0.7034186147, 1.707614701))), vec3<f32>(0.0), vec3<f32>(1.0));
}
fn toDisplay(c: vec3<f32>) -> vec3<f32> {
  let t = i32(cu.b1.w);
  if (t == 3) { return cameraLook(c); }
  if (t == 0) { return AgXToneMapping(c); }
  if (t == 1) { return ACESFilmicToneMapping(c); }
  return clamp(softFilmic(c * 1.2), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn log10f(x: f32) -> f32 { return log(x) / log(10.0); }
fn encSLog3(x: f32) -> f32 {
  return select((x * (171.2102946929 - 95.0) / 0.01125 + 95.0) / 1023.0, (420.0 + log10f((x + 0.01) / 0.19) * 261.5) / 1023.0, x >= 0.01125);
}
fn encLogC3(x: f32) -> f32 {
  return select(5.367655 * x + 0.092809, 0.247190 * log10f(5.555556 * x + 0.052272) + 0.385537, x > 0.010591);
}
fn encVLog(x: f32) -> f32 {
  return select(0.241514 * log10f(x + 0.00873) + 0.598206, 5.6 * x + 0.125, x < 0.01);
}
fn encAppleLog(x: f32) -> f32 {
  let R0 = -0.05641088; let Rt = 0.01; let c = 47.28711236;
  let b = 0.00964052; let g = 0.08550479; let d = 0.69336945;
  if (x >= Rt) { return g * log2(x + b) + d; }
  if (x >= R0) { return c * (x - R0) * (x - R0); }
  return 0.0;
}
fn encACEScct(x: f32) -> f32 {
  return select((log2(x) + 9.72) / 17.52, 10.5402377416545 * x + 0.0729055341958355, x <= 0.0078125);
}
fn encodeLog(c: vec3<f32>, curve: i32) -> vec3<f32> {
  if (curve == 1) { return vec3<f32>(encSLog3(c.r), encSLog3(c.g), encSLog3(c.b)); }
  if (curve == 2) { return vec3<f32>(encLogC3(c.r), encLogC3(c.g), encLogC3(c.b)); }
  if (curve == 3) { return vec3<f32>(encVLog(c.r), encVLog(c.g), encVLog(c.b)); }
  if (curve == 4) { return vec3<f32>(encAppleLog(c.r), encAppleLog(c.g), encAppleLog(c.b)); }
  if (curve == 5) { return vec3<f32>(encACEScct(c.r), encACEScct(c.g), encACEScct(c.b)); }
  return c;
}

@fragment fn fs_stage_b(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let vUv = gl_uv(pos);
  let texel = cu.a2.zw;
  // gl_FragCoord (bottom-left origin)
  let frag = vec2<f32>(pos.x, cu.b2.w - pos.y);
  var c = readAcc(vUv);
  let scene = c;
  let sharpen = cu.b0.z;
  if (sharpen > 0.0) {
    let b = (readAcc(vUv + vec2<f32>(texel.x, 0.0)) + readAcc(vUv - vec2<f32>(texel.x, 0.0)) +
             readAcc(vUv + vec2<f32>(0.0, texel.y)) + readAcc(vUv - vec2<f32>(0.0, texel.y))) * 0.25;
    let r = log((c + 1e-4) / (b + 1e-4));
    c = c * exp(clamp(r * sharpen * 0.8, vec3<f32>(-0.35), vec3<f32>(0.35)));
  }
  let clipLevel = 0.18 * pow(2.0, cu.b1.x * 0.45);
  c = clipLevel * (1.0 - exp(-c / clipLevel));
  let medium = i32(cu.b2.x);
  let mode = i32(cu.b1.y);
  let grain = cu.b0.x;
  if (grain > 0.0 && (medium < 2 || mode == 1)) {
    let g = floor(frag / cu.b0.y);
    let tt = floor(cu.b0.w * 240.0);
    var n = vec3<f32>(0.0);
    for (var k = 0; k < 4; k++) {
      let o = vec2<f32>(f32(k & 1), f32(k >> 1u));
      let h = vec3<f32>(hash3(vec3<f32>(g + o, tt)), hash3(vec3<f32>(g + o + 37.0, tt)), hash3(vec3<f32>(g + o + 71.0, tt))) - 0.5;
      n += h * select(0.15, 0.55, k == 0);
    }
    n *= 3.4;
    let sigma = grain * sqrt(0.00004 + 0.0025 * max(c, vec3<f32>(0.0))) * vec3<f32>(1.15, 1.0, 1.35);
    c = max(c + n * sigma, vec3<f32>(0.0));
  }
  // consumer in-camera processing (see CameraPass.ts for the steps)
  let codec = cu.b3.x > 0.5 && mode == 0;
  let comp = cu.b3.y;
  let time = cu.b0.w;
  let px = floor(frag);
  var flatness = 1.0;
  if (codec) {
    let nb = (readAt(px + vec2<f32>(1.0, 0.0)) + readAt(px - vec2<f32>(1.0, 0.0)) + readAt(px + vec2<f32>(0.0, 1.0)) + readAt(px - vec2<f32>(0.0, 1.0))
            + readAt(px + vec2<f32>(2.0, 1.0)) + readAt(px - vec2<f32>(2.0, 1.0)) + readAt(px + vec2<f32>(1.0, -2.0)) + readAt(px - vec2<f32>(1.0, -2.0))) / 8.0;
    let diff = abs(log2((lum(scene) + 1e-4) / (lum(nb) + 1e-4)));
    c = mix(c, nb, cu.b3.z * (1.0 - smoothstep(0.05, 0.5, diff)));
    if (cu.b4.x > 0.5) {
      let b0 = floor(px / 2.0) * 2.0;
      let bc = (readAt(b0) + readAt(b0 + vec2<f32>(1.0, 0.0)) + readAt(b0 + vec2<f32>(0.0, 1.0)) + readAt(b0 + vec2<f32>(1.0, 1.0))) * 0.25;
      c = max(lum(c), 0.0) * bc / max(lum(bc), 1e-5);
    }
    if (comp > 0.0) {
      let B = cu.b4.z;
      let o0 = floor(px / B) * B;
      let c00 = readAt(o0);
      let c10 = readAt(o0 + vec2<f32>(B - 1.0, 0.0));
      let c01 = readAt(o0 + vec2<f32>(0.0, B - 1.0));
      let c11 = readAt(o0 + vec2<f32>(B - 1.0));
      let f = (px - o0) / max(B - 1.0, 1.0);
      let bil = mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
      let mean = lum((c00 + c10 + c01 + c11) * 0.25) + 1e-4;
      let v = abs(log2((lum(c00) + 1e-4) / mean)) + abs(log2((lum(c11) + 1e-4) / mean)) + abs(log2((lum(c10) + 1e-4) / mean)) + abs(log2((lum(c01) + 1e-4) / mean));
      flatness = 1.0 - smoothstep(0.1, 0.9, v);
      c = mix(c, bil, comp * flatness * 0.85);
      c *= 1.0 + (hash3(vec3<f32>(px, floor(time * 24.0))) - 0.5) * comp * (1.0 - flatness) * 0.12;
    }
  }
  if (medium == 1) {
    let mono = dot(c, vec3<f32>(0.24, 0.67, 0.09));
    c = vec3<f32>(max(0.0, mono - 0.009) * 1.12);
  } else if (medium == 3 && mode == 0) {
    // 2009 HD news camera: slightly soft horizontally, 4:2:0 chroma, CCD smear
    let hx = vec2<f32>(0.5 / 1440.0, 0.0);
    let l3 = c * 0.5 + (readAcc(vUv + hx) + readAcc(vUv - hx)) * 0.25;
    let cx = vec2<f32>(1.0 / 960.0, 0.0);
    let ch = c * 0.5 + (readAcc(vUv + cx) + readAcc(vUv - cx)) * 0.25;
    c = max(vec3<f32>(lum(l3)) + (ch - lum(ch)) * 1.08, vec3<f32>(0.0));
    var sm = 0.0;
    for (var k = 0; k < 64; k++) {
      sm += max(lum(readAcc(vec2<f32>(vUv.x, (f32(k) + 0.5) / 64.0))) - clipLevel * 4.0, 0.0);
    }
    c += vec3<f32>(0.95, 0.97, 1.0) * clipLevel * 0.09 * (1.0 - exp(-sm / 64.0 * 0.05 / clipLevel));
  } else if (medium == 2 && mode == 0) {
    // composite SD tape: ~340 lines, soft and slightly shifted colour, timebase wobble
    let line = floor((1.0 - vUv.y) * 480.0);
    let uv = vUv + vec2<f32>((hash3(vec3<f32>(line, floor(time * 29.97), 17.0)) - 0.5) * 0.0004, 0.0);
    var acc = vec3<f32>(0.0);
    var wsum = 0.0;
    for (var j = -1; j <= 1; j++) {
      for (var i = -3; i <= 3; i++) {
        let w = (4.0 - abs(f32(i))) * (2.0 - abs(f32(j)));
        acc += readAcc(uv + vec2<f32>(f32(i) * 0.5 / 330.0, f32(j) * 0.5 / 340.0)) * w;
        wsum += w;
      }
    }
    var ch = vec3<f32>(0.0);
    var cs = 0.0;
    for (var i = -4; i <= 4; i++) {
      let w = 5.0 - abs(f32(i));
      ch += readAcc(uv - vec2<f32>(1.0 / 500.0, 0.0) + vec2<f32>(f32(i) * 0.25 / 70.0, 0.0)) * w;
      cs += w;
    }
    ch /= cs;
    c = max(vec3<f32>(lum(acc / wsum)) + (ch - lum(ch)) * 0.85, vec3<f32>(0.0));
  }
  var o: vec3<f32>;
  if (mode == 1) {
    let gamut = mat3x3<f32>(cu.g0.xyz, cu.g1.xyz, cu.g2.xyz);
    o = encodeLog(max(gamut * c, vec3<f32>(-0.05)), i32(cu.b1.z));
  } else {
    o = toDisplay(c);
    let zero = vec3<f32>(0.0);
    let one = vec3<f32>(1.0);
    if (codec) {
      if (cu.b3.w > 0.0) {
        let bl = toDisplay((readAt(px + vec2<f32>(2.0, 0.0)) + readAt(px - vec2<f32>(2.0, 0.0)) + readAt(px + vec2<f32>(0.0, 2.0)) + readAt(px - vec2<f32>(0.0, 2.0))) * 0.25);
        o = clamp(o + (o - bl) * cu.b3.w * 1.4, zero, one);
      }
      let punch = cu.b4.y;
      if (punch > 0.0) {
        o = mix(vec3<f32>(lum(o)), o, 1.0 + punch * 0.45);
        o = clamp((o - 0.04 * punch) / (1.0 - 0.08 * punch), zero, one);
        o = mix(o, o * o * (3.0 - 2.0 * o), punch * 0.5);
      }
    }
    if (cu.b2.y > 0.5) { o = vec3<f32>(srgbEnc(o.r), srgbEnc(o.g), srgbEnc(o.b)); }
    if (medium == 3) {
      let bl = toDisplay((readAt(px + vec2<f32>(1.5, 0.0)) + readAt(px - vec2<f32>(1.5, 0.0)) + readAt(px + vec2<f32>(0.0, 1.5)) + readAt(px - vec2<f32>(0.0, 1.5))) * 0.25);
      let d = o - bl;
      o = clamp(o + d * smoothstep(0.035, 0.11, abs(lum(d))) * 0.7, zero, one);
      let n = hash3(vec3<f32>(floor(vUv * vec2<f32>(1440.0, 1080.0)), floor(time * 59.94))) - 0.5;
      o = clamp(o + n * (1.0 - 0.7 * smoothstep(0.15, 0.7, lum(o))) * min(grain, 2.0) * 0.012, zero, one);
    } else if (medium == 2) {
      let row = floor((1.0 - vUv.y) * 480.0);
      let tf = floor(time * 29.97);
      let nx = vUv.x * 330.0;
      let n0 = hash3(vec3<f32>(floor(nx), row, tf));
      let n1 = hash3(vec3<f32>(floor(nx) + 1.0, row, tf));
      let streak = mix(n0, n1, smoothstep(0.0, 1.0, fract(nx))) - 0.5;
      let shade = 1.0 - 0.6 * smoothstep(0.2, 0.8, lum(o));
      o = clamp(o + streak * shade * min(grain, 2.0) * 0.010, zero, one);
      let cx = floor(vUv.x * 40.0);
      let cn = vec2<f32>(hash3(vec3<f32>(cx, row, tf + 3.0)), hash3(vec3<f32>(cx, row, tf + 7.0))) - 0.5;
      o = clamp(o + vec3<f32>(cn.x, -0.5 * (cn.x + cn.y), cn.y) * shade * min(grain, 2.0) * 0.006, zero, one);
    }
    if (codec) {
      let steps = mix(255.0, mix(255.0, 48.0, comp), flatness);
      o = floor(o * steps + 0.5) / steps;
    }
  }
  return vec4<f32>(o, 1.0);
}
