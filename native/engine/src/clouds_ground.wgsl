// Cloud shadow maps (BSM) lookups, shared by the light pass and the water (needs clouds_common).
@group(1) @binding(7) var cloud_bsm: texture_2d_array<f32>;
const C_SHADOW_SAMPLES: i32 = 8;

fn c_to_ecef_rel(rel: vec3<f32>) -> vec3<f32> { return rel; }
fn c_cascade_uv(rel: vec3<f32>, k: i32) -> vec2<f32> {
  var m = cu.sh_mat0;
  if (k == 1) { m = cu.sh_mat1; } else if (k == 2) { m = cu.sh_mat2; }
  let c = m * vec4<f32>(rel, 1.0);
  return c.xy / c.w * 0.5 + 0.5;
}
// texture(shadowBuffer, vec3(uv, k)) with linear filtering (manual: the map is rgba32float)
fn c_bsm(uv: vec2<f32>, k: i32) -> vec4<f32> {
  let size = vec2<f32>(textureDimensions(cloud_bsm).xy);
  // GL uv (y up) -> our rows (y down)
  let t = vec2<f32>(uv.x, 1.0 - uv.y) * size - 0.5;
  let f = fract(t);
  let i0 = vec2<i32>(floor(t));
  let mx = vec2<i32>(size) - 1;
  let a = textureLoad(cloud_bsm, clamp(i0, vec2<i32>(0), mx), k, 0);
  let b = textureLoad(cloud_bsm, clamp(i0 + vec2<i32>(1, 0), vec2<i32>(0), mx), k, 0);
  let c = textureLoad(cloud_bsm, clamp(i0 + vec2<i32>(0, 1), vec2<i32>(0), mx), k, 0);
  let d = textureLoad(cloud_bsm, clamp(i0 + vec2<i32>(1, 1), vec2<i32>(0), mx), k, 0);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
fn c_interval(k: i32) -> vec2<f32> {
  if (k == 0) { return cu.sh_int0.xy; }
  if (k == 1) { return cu.sh_int0.zw; }
  return cu.sh_int1.xy;
}
fn c_faded_cascade(rel: vec3<f32>, jitter: f32) -> i32 {
  let vp = cu.view * vec4<f32>(rel, 1.0);
  let near = cu.heights.w;
  let far = cu.shl.w;
  let depth = (vp.z + near) / (near - far);
  var next = -1;
  var prev = -1;
  var alpha = 0.0;
  for (var i = 0; i < 3; i++) {
    var iv = c_interval(i);
    let center = (iv.x + iv.y) * 0.5;
    let edge = select(iv.y, iv.x, depth < center);
    let margin = edge * edge * 0.5;
    iv += margin * vec2<f32>(-0.5, 0.5);
    if (i < 2) {
      if (depth >= iv.x && depth < iv.y) {
        prev = next; next = i;
        alpha = clamp(min(depth - iv.x, iv.y - depth) / margin, 0.0, 1.0);
      }
    } else {
      if (depth >= iv.x) {
        prev = next; next = i;
        alpha = clamp((depth - iv.x) / margin, 0.0, 1.0);
      }
    }
  }
  return select(prev, next, jitter <= alpha);
}
fn c_vogel(i: i32, n: i32, phi: f32) -> vec2<f32> {
  let r = sqrt(f32(i) + 0.5) / sqrt(f32(n));
  let theta = f32(i) * 2.39996322972865332 + phi;
  return r * vec2<f32>(cos(theta), sin(theta));
}
fn c_ign(coord: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(coord, vec2<f32>(0.06711056, 0.00583715))));
}

fn clouds_ground_transmittance(pos_km: vec3<f32>, rel: vec3<f32>, jitter: f32, frag: vec2<f32>, radius: f32) -> f32 {
  let p = pos_km / 0.001;
  let to_top = c_ray_sphere_second(p, cu.sun.yzw, c_bottom() + cu.heights.x);
  if (to_top <= 0.0) { return 1.0; }
  let k = c_faded_cascade(rel, jitter);
  if (k < 0) { return 1.0; }
  let uv = c_cascade_uv(rel, k);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return 1.0; }
  var sum = 0.0;
  let phi = c_ign(frag) * 2.0 * C_PI;
  for (var i = 0; i < C_SHADOW_SAMPLES; i++) {
    let o = c_vogel(i, C_SHADOW_SAMPLES, phi);
    let s = c_bsm(uv + o * radius * cu.shf.y, k);
    sum += min(s.b, s.g * max(0.0, to_top - s.r));
  }
  return exp(-sum / f32(C_SHADOW_SAMPLES));
}
