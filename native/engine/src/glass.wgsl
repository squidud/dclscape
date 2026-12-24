// Windows found by the window model (test, dev builds of the app only): the app's looks at each wall are laid
// back over the G-buffer, as src/glass/glassMarks.ts does it in the viewport. Two targets:
//   marks: r glass (weighted), g the weight (0: no look covers it), ba which way the pane faces (east, north), weighted
//   panes: rg how far along the wall and up the window's middle is (m), ba whether it has one that way (-1: next to no
//   glass was found on the wall around); weighted
struct GlassU {
  // frame-relative world -> piece clip, and back
  vp: mat4x4<f32>,
  inv_vp: mat4x4<f32>,
  // rows of world -> the map frame of the looks (metres east, north, up; frame-relative)
  r0: vec4<f32>,
  r1: vec4<f32>,
  r2: vec4<f32>,
  // camera there; w: radians per pixel
  cam: vec4<f32>,
  // piece target size; z: cos(tilt)
  size: vec4<f32>,
}
@group(0) @binding(0) var<uniform> gu: GlassU;
@group(0) @binding(1) var g_depth: texture_depth_2d;
@group(0) @binding(2) var g_normal: texture_2d<f32>;
@group(0) @binding(3) var atlas: texture_2d_array<f32>;
@group(0) @binding(4) var shape: texture_2d_array<f32>;
@group(0) @binding(5) var pane_mid: texture_2d_array<f32>;
@group(0) @binding(6) var smp: sampler;

const WM = 60.0; const HM = 45.0; const FRONT = 12.0; const BACK = 45.0; const DEEP = 57.0;
const REACH = 2.6;

struct V {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) at: vec3<f32>,
  @location(1) @interpolate(flat) f: vec3<f32>,
  @location(2) @interpolate(flat) layer: f32,
}

fn right_of(f: vec3<f32>) -> vec3<f32> { return normalize(vec3<f32>(f.y, -f.x, 0.0)); }
fn to_map(v: vec3<f32>) -> vec3<f32> { return vec3<f32>(dot(gu.r0.xyz, v), dot(gu.r1.xyz, v), dot(gu.r2.xyz, v)); }
fn from_map(m: vec3<f32>) -> vec3<f32> { return gu.r0.xyz * m.x + gu.r1.xyz * m.y + gu.r2.xyz * m.z; }

@vertex fn vs_box(@builtin(vertex_index) vi: u32, @location(0) at: vec4<f32>, @location(1) f: vec4<f32>) -> V {
  // a unit cube, its triangles counter-clockwise from outside
  var c = array<vec3<f32>, 36>(
    vec3(1.,0.,0.), vec3(1.,1.,0.), vec3(1.,1.,1.), vec3(1.,0.,0.), vec3(1.,1.,1.), vec3(1.,0.,1.),
    vec3(0.,0.,0.), vec3(0.,0.,1.), vec3(0.,1.,1.), vec3(0.,0.,0.), vec3(0.,1.,1.), vec3(0.,1.,0.),
    vec3(0.,1.,0.), vec3(0.,1.,1.), vec3(1.,1.,1.), vec3(0.,1.,0.), vec3(1.,1.,1.), vec3(1.,1.,0.),
    vec3(0.,0.,0.), vec3(1.,0.,0.), vec3(1.,0.,1.), vec3(0.,0.,0.), vec3(1.,0.,1.), vec3(0.,0.,1.),
    vec3(0.,0.,1.), vec3(1.,0.,1.), vec3(1.,1.,1.), vec3(0.,0.,1.), vec3(1.,1.,1.), vec3(0.,1.,1.),
    vec3(0.,0.,0.), vec3(0.,1.,0.), vec3(1.,1.,0.), vec3(0.,0.,0.), vec3(1.,1.,0.), vec3(1.,0.,0.));
  let q = c[vi] - 0.5;
  let r = right_of(f.xyz);
  let u = cross(r, f.xyz);
  let p = at.xyz + r * q.x * WM + u * q.y * HM + f.xyz * ((BACK - FRONT) * 0.5 - q.z * DEEP);
  var o: V;
  o.pos = gu.vp * vec4<f32>(from_map(p), 1.0);
  o.at = at.xyz; o.f = f.xyz; o.layer = at.w;
  return o;
}

struct Out { @location(0) marks: vec4<f32>, @location(1) panes: vec4<f32> }

@fragment fn fs_marks(v: V) -> Out {
  let px = vec2<i32>(floor(v.pos.xy));
  let d = textureLoad(g_depth, px, 0);
  let nn = textureLoad(g_normal, px, 0);
  if (d <= 0.0 || nn.w <= 0.5 || nn.w > 1.5 || all(nn.xyz == vec3<f32>(0.0))) { discard; }
  let ndc = vec2<f32>(v.pos.x / gu.size.x * 2.0 - 1.0, 1.0 - v.pos.y / gu.size.y * 2.0);
  let wh = gu.inv_vp * vec4<f32>(ndc, d, 1.0);
  let p = to_map(wh.xyz / wh.w);
  let n = to_map(normalize(nn.xyz));
  let f2 = normalize(v.f.xy);
  let face = -dot(normalize(n.xy + vec2<f32>(1e-6, 0.0)), f2);
  if (abs(n.z) > 0.7 || face < 0.4) { discard; }
  let r = right_of(v.f);
  let u = cross(r, v.f);
  let dp = p - v.at;
  var q = vec2<f32>(dot(dp, r) / WM, -dot(dp, u) / HM);
  let e = 0.5 - abs(q);
  if (min(e.x, e.y) <= 0.0) { discard; }
  q += 0.5;
  let z = dot(dp, v.f) + FRONT;
  if (z < 0.0 || z > DEEP) { discard; }
  let layer = i32(v.layer);
  // the nearest of the four cells around whose wall is this wall
  let gs = vec2<i32>(textureDimensions(shape));
  let b = vec2<i32>(floor(q * vec2<f32>(gs) - 0.5));
  var g = vec4<f32>(0.0);
  var off = 99.0;
  for (var i = 0; i < 4; i++) {
    let c = textureLoad(shape, clamp(b + vec2<i32>(i & 1, i >> 1u), vec2<i32>(0), gs - 1), layer, 0);
    let o = abs(c.r * DEEP - z);
    if (c.a > 0.5 && o < off) { off = o; g = c; }
  }
  var w = 1.0 - smoothstep(2.0, 3.5, off);
  if (w <= 0.0) { discard; }
  w *= pow(face, 4.0) * smoothstep(0.0, 0.1, min(e.x, e.y));
  let a = (g.g * 255.0 - 128.0) / 127.0 * 1.047198;
  let fc = sin(a) * r.xy - cos(a) * f2;
  // the share of this pixel that is glass, not just its middle
  let foot = length(p - gu.cam.xyz) * gu.cam.w;
  let s = vec2<f32>(foot / max(face, 0.25) / WM, foot / HM);
  var c = 0.0;
  for (var y = 0; y < 4; y++) { for (var x = 0; x < 4; x++) {
    c += textureSampleLevel(atlas, smp, q + (vec2<f32>(f32(x), f32(y)) - 1.5) / 3.0 * s, layer, 0.0).r;
  } }
  let ps = vec2<f32>(textureDimensions(pane_mid));
  let cell = floor(q * ps);
  let m = floor(textureLoad(pane_mid, clamp(vec2<i32>(cell), vec2<i32>(0), vec2<i32>(ps) - 1), layer, 0).rg * 255.0 + 0.5);
  // (both 255: next to no glass found around here; told apart by a negative weight)
  let bare = step(254.5, min(m.x, m.y));
  let has = step(vec2<f32>(0.5), m) * (1.0 - bare);
  // (measured from the middle of the map's cell: add the way there)
  let way = ((cell + 0.5) / ps - q) * vec2<f32>(WM, -HM / gu.size.z);
  var o: Out;
  o.marks = vec4<f32>(c / 16.0 * w, w, fc * w);
  o.panes = vec4<f32>(((m - 128.0) / 127.0 * REACH + way) * has, has - bare) * w;
  return o;
}
