// Lightning channels: a port of the app's LightningPass bolt material. A hot core inside a
// glow, hidden behind buildings; the reflection (mirror = 1) shows only on water, broken up
// by ripples. Added into the pre-exposed frame after the water (scale = cdUnits x
// pre-exposure). The app's GL conventions are kept (NDC y up, gl_FragCoord bottom-left).

struct BoltU {
  proj: mat4x4<f32>,
  res: vec4<f32>, // width, height, time, scale
}
@group(0) @binding(0) var<uniform> u: BoltU;
// r: view-axis distance (1e9 = sky), g: the water mask
@group(0) @binding(1) var vz: texture_2d<f32>;

struct VOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) across: f32,
  @location(1) bright: f32,
  @location(2) depth: f32,
  @location(3) width_px: f32,
  @location(4) mirror: f32,
  @location(5) occ: f32,
}

@vertex fn vs_bolt(@location(0) pa: vec3<f32>, @location(1) pb: vec3<f32>, @location(2) corner: vec2<f32>, @location(3) widthM: f32, @location(4) bright: f32, @location(5) mirror: f32, @location(6) preal: vec3<f32>) -> VOut {
  var o: VOut;
  o.mirror = mirror; o.across = corner.y; o.bright = bright; o.depth = 0.0; o.width_px = 3.0;
  o.occ = 1.0;
  let resolution = u.res.xy;
  if (mirror > 0.5) {
    let rc = u.proj * vec4<f32>(preal, 1.0);
    let ruv = rc.xy / rc.w * 0.5 + 0.5;
    if (rc.w > 0.0 && ruv.x > 0.0 && ruv.y > 0.0 && ruv.x < 1.0 && ruv.y < 1.0) {
      let px = clamp(vec2<i32>(vec2<f32>(ruv.x, 1.0 - ruv.y) * resolution), vec2<i32>(0), vec2<i32>(resolution) - 1);
      let rz = textureLoad(vz, px, 0).r;
      o.occ = select(1.0, 0.0, -preal.z > rz);
    }
  }
  if (pa.z > -1.0 && pb.z > -1.0) { o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); return o; }
  let ca = u.proj * vec4<f32>(pa, 1.0);
  let cb = u.proj * vec4<f32>(pb, 1.0);
  let sa = ca.xy / ca.w * 0.5 * resolution;
  let sb = cb.xy / cb.w * 0.5 * resolution;
  let d = sb - sa;
  var dir = vec2<f32>(0.0, 1.0);
  if (length(d) > 1e-4) { dir = normalize(d); }
  let nrm = vec2<f32>(-dir.y, dir.x);
  let p = mix(pa, pb, corner.x);
  let focalPx = u.proj[1][1] * resolution.y * 0.5;
  let wPx = max(widthM * focalPx / max(-p.z, 1.0), 3.0);
  let s = mix(sa, sb, corner.x) + nrm * corner.y * wPx * 0.5 + dir * (corner.x * 2.0 - 1.0) * wPx * 0.25;
  let c = u.proj * vec4<f32>(p, 1.0);
  o.pos = vec4<f32>(s / (0.5 * resolution) * c.w, clamp(0.5 * (c.z + c.w), 0.0, c.w), c.w);
  o.depth = -p.z;
  o.width_px = wPx;
  return o;
}

fn rh(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453); }
fn rn(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  return mix(mix(rh(i), rh(i + vec2<f32>(1.0, 0.0)), w.x), mix(rh(i + vec2<f32>(0.0, 1.0)), rh(i + vec2<f32>(1.0, 1.0)), w.x), w.y);
}

const BOLT_COLOR: vec3<f32> = vec3<f32>(0.82, 0.86, 1.0);
// the channels are scaled to frame units (cdUnits x pre-exposure) as they are drawn: the core
// is millions of cd/m², past the largest half float, so the bolt target would clip it
// (the app did until 0.7.1); the frame's own limit applies after the add
const HALF_MAX: f32 = 65504.0;
@group(0) @binding(2) var bolt_tex: texture_2d<f32>;

@fragment fn fs_bolt(i: VOut) -> @location(0) vec4<f32> {
  let px = vec2<i32>(floor(i.pos.xy));
  let t = textureLoad(vz, px, 0);
  let x = abs(i.across);
  let corePx = 1.2 / i.width_px;
  let core = 1.0 - smoothstep(corePx * 0.5, corePx, x);
  let glow = exp(-x * x * 9.0);
  if (i.mirror > 0.5) {
    var wm = t.g;
    if (wm < 0.05) { discard; }
    wm *= i.occ;
    if (wm < 0.02) { discard; }
    let fc = vec2<f32>(i.pos.x, u.res.y - i.pos.y);
    let q = fc / u.res.y * vec2<f32>(18.0, 110.0);
    let time = u.res.z;
    let rip = rn(q + vec2<f32>(time * 0.7, time * 2.3)) * 0.65 + rn(q * 2.3 + vec2<f32>(-time * 1.1, time * 3.1)) * 0.35;
    let glit = smoothstep(0.55, 0.72, rip) * 3.0;
    return vec4<f32>(min(BOLT_COLOR * i.bright * u.res.w * wm * glit * (core * 1.2 + glow * 0.8), vec3<f32>(HALF_MAX)), 0.0);
  }
  if (i.depth > t.r) { discard; }
  return vec4<f32>(min(BOLT_COLOR * i.bright * u.res.w * (core * 6.0 + glow * 0.6), vec3<f32>(HALF_MAX)), 0.0);
}

@vertex fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}
// added into the frame (the bolt target is already in frame units)
@fragment fn fs_comp(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let b = textureLoad(bolt_tex, vec2<i32>(floor(p.xy)), 0).rgb;
  var c = min(b, vec3<f32>(HALF_MAX));
  if (any(c != c)) { c = vec3<f32>(0.0); }
  return vec4<f32>(c, 0.0);
}
