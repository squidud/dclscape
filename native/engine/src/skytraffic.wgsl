// The app's SkyTrafficPass (src/render/SkyTrafficPass.ts): aircraft / vehicle point lights
// (illuminance at the lens -> radiance per pixel, a unit-energy tent splat) and contrail
// coverage, depth-tested against the scene, then composited over the pre-exposed frame.

struct SkyU {
  vp: mat4x4<f32>,
  inv_vp: mat4x4<f32>,
  cam: vec4<f32>,     // camera rel origin, w: pre-exposure
  fwd: vec4<f32>,     // view axis, w: sprite size px
  sun: vec4<f32>,     // toward the sun, w: contrail visibility
  res: vec4<f32>,     // w, h, sigma, 1 / omega_px
  weight: vec4<f32>,  // x: sub-frame weight
}
@group(0) @binding(0) var<uniform> u: SkyU;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var sky: texture_2d<f32>;
@group(0) @binding(3) var vz: texture_2d<f32>;

// SkyTrafficPass depthTest: behind the scene by more than 0.05% + 0.5 m
fn occluded(view_z: f32, px: vec2<f32>) -> bool {
  let scene_z = textureLoad(vz, vec2<i32>(floor(px)), 0).r;
  return view_z > scene_z * 1.0005 + 0.5;
}

struct LO { @builtin(position) pos: vec4<f32>, @location(0) rad: vec3<f32>, @location(1) z: f32, @location(2) o: vec2<f32> }
@vertex fn vs_light(@builtin(vertex_index) vi: u32, @location(0) p: vec3<f32>, @location(1) e: vec3<f32>) -> LO {
  var o: LO;
  let corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0));
  let k = corners[vi];
  var c = u.vp * vec4<f32>(p, 1.0);
  let hs = u.fwd.w * 0.5;
  // pixel offset from the point (y down in pixels, up in clip space)
  c = vec4<f32>(c.xy + k * hs * 2.0 / u.res.xy * c.w, c.zw);
  o.pos = c;
  o.o = vec2<f32>(k.x, -k.y) * hs;
  o.rad = e * u.res.w * u.cam.w;
  o.z = dot(p - u.cam.xyz, u.fwd.xyz);
  if (o.z < 1.0) { o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); }
  return o;
}
@fragment fn fs_light(i: LO) -> @location(0) vec4<f32> {
  if (occluded(i.z, i.pos.xy)) { discard; }
  let sigma = u.res.z;
  let t = max(vec2<f32>(0.0), 1.0 - abs(i.o) / sigma);
  let k = t.x * t.y / (sigma * sigma);
  return vec4<f32>(i.rad * k, 0.0);
}

struct TO { @builtin(position) pos: vec4<f32>, @location(0) a: vec2<f32>, @location(1) z: f32 }
@vertex fn vs_trail(@location(0) p: vec3<f32>, @location(1) a: vec2<f32>) -> TO {
  var o: TO;
  o.pos = u.vp * vec4<f32>(p, 1.0);
  o.a = a;
  o.z = dot(p - u.cam.xyz, u.fwd.xyz);
  return o;
}
@fragment fn fs_trail(i: TO) -> @location(0) vec4<f32> {
  if (occluded(i.z, i.pos.xy)) { discard; }
  let prof = exp(-i.a.y * i.a.y * 3.0);
  return vec4<f32>(0.0, 0.0, 0.0, clamp(i.a.x * prof, 0.0, 1.0));
}

@vertex fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}
// one sub-frame's lights and coverage, weighted, into the sum
@fragment fn fs_add(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  return textureLoad(src, vec2<i32>(floor(p.xy)), 0) * u.weight.x;
}
@fragment fn fs_comp(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let px = vec2<i32>(floor(p.xy));
  var c = textureLoad(src, px, 0);
  let s = textureLoad(sky, px, 0);
  if (s.a > 1e-4) {
    let ndc = vec2<f32>(p.x / u.res.x * 2.0 - 1.0, 1.0 - p.y / u.res.y * 2.0);
    let a = u.inv_vp * vec4<f32>(ndc, 1.0, 1.0);
    let b = u.inv_vp * vec4<f32>(ndc, 0.5, 1.0);
    let dir = normalize(b.xyz / b.w - a.xyz / a.w); // reversed Z: 1 is the near plane
    let mu = max(dot(dir, u.sun.xyz), 0.0);
    let phase = 0.8 + 3.0 * pow(mu, 12.0) + 0.6 * pow(mu, 3.0);
    let L = dot(c.rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
    let lit = mix(c.rgb, vec3<f32>(L), 0.6) * 2.4 * phase;
    c = vec4<f32>(mix(c.rgb, lit, s.a * u.sun.w), c.a);
  }
  return vec4<f32>(c.rgb + s.rgb, c.a);
}
