// Precipitation: a port of the app's PrecipPass (src/render/PrecipPass.ts). Rain drops and
// snow flakes as 3D particles in boxes around the camera, each drawn as the streak it makes
// during the shutter; the light they see from the frame (env pass); then the composite,
// which adds the distant rain / snow volume beyond the boxes and lays the particles over
// the frame. Runs once per frame on the averaged, pre-exposed frame (as the water does).
//
// The app's GL conventions are kept: its NDC y is up like wgpu's; `uv_gl` is the app's vUv
// (y up), `fc_gl` its gl_FragCoord (origin bottom-left).

struct PrecipU {
  box_: vec4<f32>,      // xyz box size (m), w downpour
  layer: vec4<f32>,     // xyz layer offset, w density
  inner: vec4<f32>,     // xyz inner half size (snow shells), w represent
  cam_local: vec4<f32>, // xyz camera in the anchored ENU frame, w time
  fall: vec4<f32>,      // xyz fall velocity (ENU m/s), w shutter (s)
  cam_vel: vec4<f32>,   // xyz camera velocity (ENU m/s), w drop size (m)
  e2v0: vec4<f32>,      // columns of ENU -> view
  e2v1: vec4<f32>,
  e2v2: vec4<f32>,
  proj: mat4x4<f32>,    // the camera's GL projection
  res: vec4<f32>,       // width, height, cocK, focus distance
  flags: vec4<f32>,     // isSnow, brightness, rainVol, snowSigma
  v2e0: vec4<f32>,      // columns of view -> world-anchored ENU (fixed 0.1 degree cell)
  v2e1: vec4<f32>,
  v2e2: vec4<f32>,
  cam_enu: vec4<f32>,   // xyz camera in that frame, w ground height there
  wind: vec4<f32>,      // xy wind (m/s), z snow fall speed, w radians per pixel
  misc: vec4<f32>,      // x env easing alpha, yz how far the wind has carried everything (m)
  proj_inv: mat4x4<f32>,
}

@group(0) @binding(0) var<uniform> u: PrecipU;
@group(0) @binding(1) var frame: texture_2d<f32>;
@group(0) @binding(2) var vz: texture_2d<f32>;
@group(0) @binding(3) var particles: texture_2d<f32>;
@group(0) @binding(4) var env_tex: texture_2d<f32>;
@group(0) @binding(5) var env_prev: texture_2d<f32>;
@group(0) @binding(6) var smp: sampler;

fn gmod(x: vec3<f32>, y: vec3<f32>) -> vec3<f32> { return x - y * floor(x / y); }
fn hash1(n: f32) -> f32 { return fract(sin(n) * 43758.5453); }

// frame colour at a GL uv (y up), bilinear
fn frame_gl(uv: vec2<f32>) -> vec3<f32> { return textureSampleLevel(frame, smp, vec2<f32>(uv.x, 1.0 - uv.y), 0.0).rgb; }
// scene view-axis distance at a GL uv (1e9 = sky)
fn scene_z_gl(uv: vec2<f32>) -> f32 {
  let n = vec2<f32>(textureDimensions(vz));
  let px = clamp(vec2<i32>(floor(vec2<f32>(uv.x, 1.0 - uv.y) * n)), vec2<i32>(0), vec2<i32>(n) - 1);
  return textureLoad(vz, px, 0).r;
}

// ---- particles ----
struct PartOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) local: vec2<f32>,
  @location(1) alpha: f32,
  @location(2) depth: f32,
  @location(3) round_: f32,
}

const HIDDEN: vec4<f32> = vec4<f32>(2.0, 2.0, 2.0, 1.0);

@vertex fn vs_particle(@builtin(vertex_index) vi: u32, @location(0) seed: vec4<f32>) -> PartOut {
  var o: PartOut;
  o.pos = HIDDEN; o.local = vec2<f32>(0.0); o.alpha = 0.0; o.depth = 0.0; o.round_ = 1.0;
  // PlaneGeometry(2, 2): corners (-1, 1) (1, 1) (-1, -1) (1, -1), two triangles
  var corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
  let position = corners[vi];
  let time = u.cam_local.w;
  let shutter = u.fall.w;
  let isSnow = u.flags.x;
  if (seed.w > u.layer.w) { return o; }
  var wob = vec3<f32>(0.0); var wobVel = vec3<f32>(0.0);
  var sizeK = 1.0; var sp = 1.0;
  if (isSnow > 0.5) {
    let r1 = hash1(seed.w * 91.7 + seed.x * 13.1);
    let r2 = hash1(seed.y * 47.3 + seed.w * 5.9);
    let r3 = hash1(seed.z * 71.9 + seed.x * 3.3);
    let ph = seed.w * 61.0;
    sizeK = clamp(-log(max(r1, 1e-3)), 0.25, 3.0);
    sp = mix(0.65, 1.35, r2);
    let om = mix(2.0, 6.0, r3);
    let rr = mix(0.04, 0.16, r2) * sqrt(sizeK);
    wob = vec3<f32>(cos(om * time + ph), sin(om * time + ph), 0.0) * rr
        + vec3<f32>(sin(time * 0.9 + ph), cos(time * 0.7 + ph * 1.3), 0.0) * 0.25;
    wobVel = vec3<f32>(-sin(om * time + ph), cos(om * time + ph), 0.0) * rr * om
        + vec3<f32>(cos(time * 0.9 + ph) * 0.9, -sin(time * 0.7 + ph * 1.3) * 0.7, 0.0) * 0.25;
  }
  let boxSize = u.box_.xyz;
  let fv = vec3<f32>(u.fall.xy, u.fall.z * sp);
  var p = (seed.xyz + u.layer.xyz) * boxSize + vec3<f32>(u.misc.yz, fv.z * time) + wob - u.cam_local.xyz;
  p = gmod(p + boxSize * 0.5, boxSize) - boxSize * 0.5;
  var shell = 1.0;
  if (u.inner.x > 0.0) {
    shell = smoothstep(0.7, 1.0, length(p / u.inner.xyz));
    if (shell <= 0.0) { return o; }
  }
  let rel = fv + wobVel - u.cam_vel.xyz;
  let a = p;
  let b = p - rel * shutter;
  let e2v = mat3x3<f32>(u.e2v0.xyz, u.e2v1.xyz, u.e2v2.xyz);
  var va = e2v * a;
  var vb = e2v * b;
  let near = 0.3;
  if (va.z > -near && vb.z > -near) { return o; }
  if (va.z > -near) { va = mix(vb, va, (vb.z + near) / (vb.z - va.z)); }
  if (vb.z > -near) { vb = mix(va, vb, (va.z + near) / (va.z - vb.z)); }
  let ca = u.proj * vec4<f32>(va, 1.0);
  let cb = u.proj * vec4<f32>(vb, 1.0);
  let resolution = u.res.xy;
  let sa = ca.xy / ca.w * 0.5 * resolution;
  var sb = cb.xy / cb.w * 0.5 * resolution;
  let z = -0.5 * (va.z + vb.z);
  let focalPx = u.proj[1][1] * resolution.y * 0.5;
  let sizePx = u.cam_vel.w * sizeK * focalPx / z;
  let coc = u.res.z * abs(1.0 / u.res.w - 1.0 / z);
  let floorPx = mix(0.45, 0.7, u.box_.w) * resolution.y / 540.0;
  var w: f32;
  if (isSnow > 0.5) { w = max(max(sizePx, coc), max(1.0, floorPx)); }
  else { w = max(max(sizePx, 0.85), min(coc * 0.45, max(sizePx, 1.8 * floorPx))); }
  let d = sb - sa;
  var len = length(d);
  var dir = vec2<f32>(0.0, -1.0);
  if (len > 1e-3) { dir = d / len; }
  if (isSnow < 0.5) {
    let extension = max(0.0, 2.2 * max(0.8, floorPx) - len);
    sb += dir * extension;
    len += extension;
  }
  let nrm = vec2<f32>(-dir.y, dir.x);
  let uu = position.x * 0.5 + 0.5;
  let s = mix(sa, sb, uu) + dir * position.x * w * 0.5 + nrm * position.y * w * 0.5;
  let zz = mix(ca.w, cb.w, uu);
  let zgl = mix(ca.z, cb.z, uu);
  // GL clip z (-w..w) -> wgpu (0..w); nothing is depth tested
  o.pos = vec4<f32>(s / (0.5 * resolution) * zz, clamp(0.5 * (zgl + zz), 0.0, zz), zz);
  o.local = vec2<f32>(position.x * (len + w) / w, position.y);
  o.round_ = (len + w) / w;
  o.depth = mix(-va.z, -vb.z, uu);
  let own = max(sizePx, floorPx);
  var alpha = clamp((own * own) / (w * (len + w)) * select(0.9, 1.0, isSnow > 0.5) * u.inner.w, 0.0, 1.0);
  if (isSnow < 0.5) { alpha *= mix(0.35, 1.0, smoothstep(1.6, 4.0, len / w)); }
  let rad = length(p / (boxSize * 0.5));
  alpha *= (1.0 - smoothstep(0.7, 1.0, rad)) * shell;
  o.alpha = alpha;
  return o;
}

@fragment fn fs_particle(i: PartOut) -> @location(0) vec4<f32> {
  let sceneZ = textureLoad(vz, vec2<i32>(floor(i.pos.xy)), 0).r;
  if (i.depth > sceneZ) { discard; }
  let ax = max(abs(i.local.x) - (i.round_ - 1.0), 0.0);
  let r = length(vec2<f32>(ax, i.local.y));
  let a = (1.0 - smoothstep(0.55, 1.0, r)) * i.alpha;
  if (a < 0.002) { discard; }
  return vec4<f32>(vec3<f32>(a), a);
}

// ---- fullscreen passes ----
@vertex fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

// the light the rain sees: pixel 0 = mean of the sky pixels in the upper half (a = sky
// fraction), pixel 1 = mean of the frame, from a 64 x 36 grid (as PrecipPass.ts), eased over time
@fragment fn fs_env(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  var acc = vec3<f32>(0.0); var all_ = vec3<f32>(0.0);
  var n = 0.0;
  for (var j = 0; j < 36; j++) {
    for (var i = 0; i < 64; i++) {
      let uv = vec2<f32>((f32(i) + 0.5) / 64.0, (f32(j) + 0.5) / 36.0);
      var c = min(frame_gl(uv), vec3<f32>(64.0));
      if (any(c != c)) { c = vec3<f32>(0.0); }
      all_ += c;
      if (uv.y > 0.5 && scene_z_gl(uv) >= 1e9) { acc += c; n += 1.0; }
    }
  }
  let px = i32(p.x);
  let pr = textureLoad(env_prev, vec2<i32>(px, 0), 0);
  var cur: vec4<f32>;
  if (px == 0) { cur = vec4<f32>(select(pr.rgb, acc / max(n, 1.0), n > 0.0), n / 1152.0); }
  else { cur = vec4<f32>(all_ / 2304.0, 1.0); }
  return mix(pr, cur, u.misc.x);
}

fn sky_dome() -> vec3<f32> {
  let sk = textureLoad(env_tex, vec2<i32>(0, 0), 0);
  let around = textureLoad(env_tex, vec2<i32>(1, 0), 0).rgb;
  return mix(around * 3.0, sk.rgb, smoothstep(0.0, 0.08, sk.a));
}
// whole-number hash of a cell: the same in the viewport and the render engine (sin() of large numbers was not)
fn r_hash(p: vec2<f32>) -> f32 {
  let q = bitcast<vec2<u32>>(vec2<i32>(floor(p + 0.5))) * vec2<u32>(1597334673u, 3812015801u);
  return f32((q.x ^ q.y) * 1597334673u) * 2.3283064e-10;
}
fn r_noise(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  return mix(mix(r_hash(i), r_hash(i + vec2<f32>(1.0, 0.0)), w.x), mix(r_hash(i + vec2<f32>(0.0, 1.0)), r_hash(i + vec2<f32>(1.0, 1.0)), w.x), w.y);
}

struct Ray { dir_e: vec3<f32>, dmax: f32 }
fn view_ray(uv: vec2<f32>, t0: f32) -> Ray {
  let sz = scene_z_gl(uv);
  let vp = u.proj_inv * vec4<f32>(uv * 2.0 - 1.0, 1.0, 1.0);
  let dirV = normalize(vp.xyz / vp.w);
  var dmax = 4000.0;
  if (sz < 1e9) { dmax = min(dmax, sz / max(-dirV.z, 1e-3)); }
  let v2e = mat3x3<f32>(u.v2e0.xyz, u.v2e1.xyz, u.v2e2.xyz);
  return Ray(v2e * dirV, dmax);
}

fn rain_volume(col: vec3<f32>, env: vec3<f32>, uv: vec2<f32>, fc: vec2<f32>) -> vec3<f32> {
  let t0 = 50.0;
  let r = view_ray(uv, t0);
  if (r.dmax <= t0) { return col; }
  let time = u.cam_local.w;
  let windH = u.wind.xy;
  let sigma0 = pow(u.flags.z, 1.5) * 0.0014;
  let jit = fract(52.9829189 * fract(dot(fc, vec2<f32>(0.06711056, 0.00583715))));
  var Tacc = 1.0;
  var L = vec3<f32>(0.0);
  var tPrev = t0;
  for (var i = 1; i <= 24; i++) {
    var t = max(t0 * pow(r.dmax / t0, (f32(i) - 1.0 + jit) / 24.0), tPrev);
    if (i == 24) { t = r.dmax; }
    let seg = t - tPrev;
    let tm = 0.5 * (t + tPrev);
    tPrev = t;
    let p = u.cam_enu.xyz + r.dir_e * tm;
    let h = p.z - u.cam_enu.w;
    let vf = 1.0 - smoothstep(800.0, 1500.0, h);
    let q = p.xy - u.misc.yz + windH * ((1200.0 - h) / 6.5);
    let sh = r_noise(q / 700.0) * 0.6 + r_noise(q / 260.0 + 7.3) * 0.4;
    let shaft = smoothstep(0.3, 0.8, sh);
    let k = 1.0 - smoothstep(1.5, 6.0, tm * u.wind.w);
    var sheet = 0.0;
    if (k > 0.0) { sheet = r_noise(vec2<f32>(dot(q, vec2<f32>(0.71, 0.71)) / 5.0, (p.z + 6.5 * time) / 55.0)) - 0.5; }
    let dens = sigma0 * vf * (0.2 + 1.9 * shaft) * (1.0 + 1.2 * k * sheet);
    let T = exp(-max(dens, 0.0) * seg);
    L += Tacc * (1.0 - T) * env;
    Tacc *= T;
  }
  return col * Tacc + L;
}

fn snow_volume(col: vec3<f32>, env: vec3<f32>, uv: vec2<f32>, fc: vec2<f32>) -> vec3<f32> {
  let t0 = 12.0;
  let r = view_ray(uv, t0);
  if (r.dmax <= t0) { return col; }
  let time = u.cam_local.w;
  let windH = u.wind.xy;
  let snowFall = u.wind.z;
  let jit = fract(52.9829189 * fract(dot(fc, vec2<f32>(0.06711056, 0.00583715))));
  var Tacc = 1.0;
  var L = vec3<f32>(0.0);
  var tPrev = t0;
  for (var i = 1; i <= 16; i++) {
    var t = max(t0 * pow(r.dmax / t0, (f32(i) - 1.0 + jit) / 16.0), tPrev);
    if (i == 16) { t = r.dmax; }
    let seg = t - tPrev;
    let tm = 0.5 * (t + tPrev);
    tPrev = t;
    let p = u.cam_enu.xyz + r.dir_e * tm;
    let h = p.z - u.cam_enu.w;
    let vf = 1.0 - smoothstep(600.0, 1200.0, h);
    let q = p.xy - u.misc.yz + windH * ((1000.0 - h) / snowFall);
    let band = r_noise(q / 500.0) * 0.6 + r_noise(q / 180.0 + 3.1) * 0.4;
    var dens = u.flags.w * vf * (0.55 + 0.9 * band);
    let k = 1.0 - smoothstep(0.6, 2.5, tm * u.wind.w);
    if (k > 0.0) {
      let f = vec3<f32>(p.xy - u.misc.yz, p.z + snowFall * time) / 1.4;
      let g = r_noise(f.xy + floor(f.z) * 17.13) * (1.0 - fract(f.z)) + r_noise(f.xy + floor(f.z + 1.0) * 17.13) * fract(f.z);
      dens *= 1.0 + 1.1 * k * (g - 0.5);
    }
    let T = exp(-max(dens, 0.0) * seg);
    L += Tacc * (1.0 - T) * env;
    Tacc *= T;
  }
  return col * Tacc + L;
}

@fragment fn fs_comp(@builtin(position) pp: vec4<f32>) -> @location(0) vec4<f32> {
  let res = u.res.xy;
  let uv = vec2<f32>(pp.x / res.x, 1.0 - pp.y / res.y);
  let fc = vec2<f32>(pp.x, res.y - pp.y);
  let px = vec2<i32>(floor(pp.xy));
  var col = textureLoad(frame, px, 0).rgb;
  let skyS = sky_dome();
  let aroundS = textureLoad(env_tex, vec2<i32>(1, 0), 0).rgb;
  let flakeL = 0.85 * (0.5 * skyS + 0.5 * min(aroundS, skyS));
  // the snow veil is lit by the grey snow cloud, as rain's (0.7 of the dome; rain 0.6), as PrecipPass.ts
  if (u.flags.w > 0.0) { col = snow_volume(col, mix(vec3<f32>(dot(skyS, vec3<f32>(0.2126, 0.7152, 0.0722))), skyS, 0.35) * 0.7, uv, fc); }
  if (u.flags.z > 0.0) {
    let skyC = sky_dome();
    let envR = mix(vec3<f32>(dot(skyC, vec3<f32>(0.2126, 0.7152, 0.0722))), skyC, 0.35) * 0.6;
    col = rain_volume(col, envR, uv, fc);
  }
  let p = textureLoad(particles, px, 0);
  if (p.a <= 0.0) { return vec4<f32>(col, 1.0); }
  var env = vec3<f32>(0.0);
  for (var i = 0; i < 6; i++) {
    let a = f32(i) * 1.047;
    env += frame_gl(clamp(uv + vec2<f32>(cos(a), sin(a)) * 0.08, vec2<f32>(0.001), vec2<f32>(0.999)));
  }
  env /= 6.0;
  let sky = sky_dome();
  env = env * 0.5 + sky * 0.5;
  var lit: vec3<f32>;
  if (u.flags.x > 0.5) { lit = flakeL; } else { lit = mix(col, max(env, sky), 0.65); }
  let dropCol = lit * u.flags.y * (p.rgb / max(p.a, 1e-4));
  return vec4<f32>(mix(col, dropCol, clamp(p.a, 0.0, 1.0)), 1.0);
}
