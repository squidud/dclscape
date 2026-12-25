// ---- cloud shadow maps (Beer shadow maps): a port of takram three-clouds shadow.frag ----
// without its structured sampling. One invocation per texel per cascade; needs clouds_common.wgsl.
// Output rows count down from the top (GL uv y = 1 - (row + 0.5) / size).

@group(0) @binding(0) var bsm_out: texture_storage_2d_array<rgba32float, write>;

fn s_march(origin: vec3<f32>, dir: vec3<f32>, max_dist: f32, jitter: f32, mip: f32) -> vec4<f32> {
  let max_it = i32(cu.sm.x);
  let period = clamp(max_dist / f32(max_it), cu.sm.y, cu.sm.z);
  let step = period;
  var dist = step * jitter;
  var ext_sum = 0.0;
  var max_od = 0.0;
  var max_od_tail = 0.0;
  var t_integral = 1.0;
  var weighted = 0.0;
  var t_sum = 0.0;
  var n = 0;
  // the shadow pass samples turbulence with implicit lod over a 512^2 map of ~1e5 m:
  // its derivative is tiny next to the texture, level 0
  for (var i = 0; i < max_it; i++) {
    if (dist > max_dist) { break; }
    let p = dist * dir + origin;
    let h = length(p) - c_bottom();
    if (c_inside_intervals(h)) { dist += step; continue; }
    let uv = c_cube_sphere_uv(p);
    let w = c_sample_weather(uv, h, mip, true);
    if (any(w.density > vec4<f32>(cu.sm2.x))) {
      let m = c_sample_media(w, p, uv, mip, jitter, 0.0);
      if (m.extinction > cu.sm2.y) {
        ext_sum += m.extinction;
        max_od += m.extinction * step;
        t_integral *= exp(-m.extinction * step);
        weighted += dist * t_integral;
        t_sum += t_integral;
        n += 1;
      }
    }
    if (t_integral <= cu.sm2.z) {
      max_od_tail = min(cu.sm.w * step * exp(f32(1 - n)), step * 0.5);
      break;
    }
    dist += step;
  }
  if (n == 0) { return vec4<f32>(max_dist, 0.0, 0.0, 0.0); }
  let front = min(weighted / t_sum, max_dist);
  return vec4<f32>(front, ext_sum / f32(n), max_od, max_od_tail);
}

@compute @workgroup_size(8, 8, 1)
fn cs_bsm(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = textureDimensions(bsm_out).xy;
  if (gid.x >= size.x || gid.y >= size.y) { return; }
  let k = i32(gid.z);
  let fs = vec2<f32>(size);
  let uv = vec2<f32>((f32(gid.x) + 0.5) / fs.x, 1.0 - (f32(gid.y) + 0.5) / fs.y);
  let clip = uv * 2.0 - 1.0;
  var inv = cu.inv_sh0;
  if (k == 1) { inv = cu.inv_sh1; } else if (k == 2) { inv = cu.inv_sh2; }
  let pt = inv * vec4<f32>(clip, -1.0, 1.0);
  let sun_pos = pt.xyz / pt.w + cu.origin.xyz + cu.alt_corr.xyz;
  let dir = normalize(-cu.sun.yzw);
  let f = c_ray_sphere_first4(sun_pos, dir, c_bottom() + vec4<f32>(cu.heights.x, cu.heights.y, 0.0, 0.0));
  let near = max(0.0, f.x);
  var far = f.y;
  if (far < 0.0) { far = 1e6; }
  let origin = near * dir + sun_pos;
  var mips = array<f32, 4>(0.0, 0.5, 1.0, 2.0);
  // Several marches averaged, their starts spread evenly over one step and the same in every texel.
  // Each frame is rendered on its own here: with noise for starts (as the app has them, smoothed over
  // time) a map came out a little different every frame, and bright clouds boiled.
  let n = max(1, i32(cu.shf.z));
  var c = vec4<f32>(0.0);
  for (var j = 0; j < n; j++) {
    c += s_march(origin, dir, far - near, (f32(j) + 0.5) / f32(n), mips[k]);
  }
  textureStore(bsm_out, vec2<i32>(gid.xy), k, c / f32(n));
}
