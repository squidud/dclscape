// ---- volumetric clouds in the light pass: a port of takram three-clouds clouds.frag ----
// (marchClouds, light shafts, haze, aerial perspective on the clouds) and of the cloud
// parts of the AP effect (ground cloud shadows). Needs clouds_common.wgsl and the
// atmosphere functions of atmosphere.wgsl. The quality preset's defines as the app runs
// them: SHAPE_DETAIL, TURBULENCE, SHADOW_LENGTH, HAZE, POWDER, GROUND_BOUNCE,
// ACCURATE_SUN_SKY_LIGHT, MULTI_SCATTERING_OCTAVES 8, SHADOW_CASCADE_COUNT 3,
// SHADOW_SAMPLE_COUNT 8, anisotropy 0.7 / -0.2 mixed 0.5.

// r: frontDepth, g: meanExtinction, b: maxOpticalDepth, a: maxOpticalDepthTail (one layer per cascade)
@group(1) @binding(7) var cloud_bsm: texture_2d_array<f32>;

const C_ANISO: vec2<f32> = vec2<f32>(0.7, -0.2);
const C_ANISO_MIX: f32 = 0.5;
const C_OCTAVES: i32 = 8;
const C_SHADOW_SAMPLES: i32 = 8;

fn c_sun_sky_scalar(position_m: vec3<f32>) -> array<vec3<f32>, 2> {
  let p = position_m * METER_TO_LENGTH_UNIT;
  let r = length(p);
  let mu_s = dot(p, cu.sun.yzw) / r;
  let sky = GetIrradiance(r, mu_s) * 2.0 * PI * SKY_L;
  let sun = SOLAR_IRRADIANCE * GetTransmittanceToSun(r, mu_s) * SUN_L;
  return array<vec3<f32>, 2>(sun, sky);
}
fn c_sun_sky_ground(p_km: vec3<f32>, normal: vec3<f32>) -> array<vec3<f32>, 2> {
  let r = length(p_km);
  let mu_s = dot(p_km, cu.sun.yzw) / r;
  let sky = GetIrradiance(r, mu_s) * (1.0 + dot(normal, p_km) / r) * 0.5 * SKY_L;
  let sun = SOLAR_IRRADIANCE * GetTransmittanceToSun(r, mu_s) * max(dot(normal, cu.sun.yzw), 0.0) * SUN_L;
  return array<vec3<f32>, 2>(sun, sky);
}

fn c_hg(g: vec2<f32>, cos_theta: f32) -> vec2<f32> {
  let g2 = g * g;
  return C_RECIPROCAL_PI4 * ((1.0 - g2) / max(vec2<f32>(1e-7), pow(1.0 + g2 - 2.0 * g * cos_theta, vec2<f32>(1.5))));
}
fn c_phase(cos_theta: f32, attenuation: f32) -> f32 {
  return dot(c_hg(C_ANISO * attenuation, cos_theta), vec2<f32>(1.0 - C_ANISO_MIX, C_ANISO_MIX));
}

// ---- cloud shadow maps (BSM) ----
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
fn c_distance_to_shadow_top(p: vec3<f32>) -> f32 {
  return c_ray_sphere_second(p, cu.sun.yzw, c_bottom() + cu.heights.x);
}
// clouds.frag sampleShadowOpticalDepth: `p` ECEF+correction (m)
fn c_shadow_od(p: vec3<f32>, offset: f32, radius: f32, jitter: f32, frag: vec2<f32>) -> f32 {
  let to_top = c_distance_to_shadow_top(p);
  if (to_top <= 0.0) { return 0.0; }
  let rel = p - cu.alt_corr.xyz - cu.origin.xyz;
  let k = c_faded_cascade(rel, jitter);
  if (k < 0) { return 0.0; }
  let uv = c_cascade_uv(rel, k);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return 0.0; }
  if (radius < 0.1) {
    let s = c_bsm(uv, k);
    return min(s.b + s.a, s.g * max(0.0, to_top - offset - s.r));
  }
  var sum = 0.0;
  let phi = c_ign(frag) * 2.0 * PI;
  for (var i = 0; i < C_SHADOW_SAMPLES; i++) {
    let o = c_vogel(i, C_SHADOW_SAMPLES, phi);
    let s = c_bsm(uv + o * radius * cu.shf.y, k);
    sum += min(s.b + s.a, s.g * max(0.0, to_top - offset - s.r));
  }
  return sum / f32(C_SHADOW_SAMPLES);
}

fn c_march_od(origin: vec3<f32>, dir: vec3<f32>, max_it: i32, mip: f32, jitter: f32, turb_lod: f32) -> vec2<f32> {
  let n = i32(max(0.0, (f32(max_it + 1) + (mip - 0.0) / (1.0 - 0.0) * (1.0 - f32(max_it + 1))) - jitter));
  if (n == 0) { return vec2<f32>(0.5, 0.0); }
  var step = cu.sec.z / f32(n);
  var next = step * jitter;
  var od = 0.0;
  var dist = 0.0;
  for (var i = 0; i < n; i++) {
    dist = next;
    let p = dist * dir + origin;
    let uv = c_cube_sphere_uv(p);
    let h = length(p) - c_bottom();
    let w = c_sample_weather(uv, h, mip, false);
    let m = c_sample_media(w, p, uv, mip, jitter, turb_lod);
    od += m.extinction * step;
    next += step;
    step *= cu.sec.w;
  }
  return vec2<f32>(od, dist);
}

fn c_multi_scattering(od: f32, cos_theta: f32) -> f32 {
  var coeffs = vec3<f32>(1.0);
  var s = 0.0;
  for (var i = 0; i < C_OCTAVES; i++) {
    let bl = exp(-od * coeffs.y);
    s += coeffs.x * bl * c_phase(cos_theta, coeffs.z);
    coeffs *= vec3<f32>(0.5);
  }
  return s;
}

struct CloudMarch { color: vec4<f32>, front: f32 }

fn c_march_clouds(origin: vec3<f32>, dir: vec3<f32>, near_far: vec2<f32>, cos_theta: f32, jitter: f32, start_tpp: f32, turb_lod: f32, frag: vec2<f32>) -> CloudMarch {
  var radiance_integral = vec3<f32>(0.0);
  var t_integral = 1.0;
  var weighted_dist = 0.0;
  var t_sum = 0.0;
  let max_dist = near_far.y - near_far.x;
  let pss = cu.march2.x;
  var step = cu.march.y + (pss - 1.0) * near_far.x;
  var dist = step * jitter * 2.0;
  let max_it = i32(cu.march.x);
  for (var i = 0; i < max_it; i++) {
    if (dist > max_dist) { break; }
    let p = dist * dir + origin;
    let h = length(p) - c_bottom();
    let mip = log2(max(1.0, start_tpp + dist * 1e-5));
    if (c_inside_intervals(h)) {
      step *= pss;
      dist += mix(step, cu.march.z, min(1.0, mip));
      continue;
    }
    let uv = c_cube_sphere_uv(p);
    let w = c_sample_weather(uv, h, mip, false);
    if (!any(w.density > vec4<f32>(cu.march2.y))) {
      step *= pss;
      dist += mix(step, cu.march.z, min(1.0, mip));
      continue;
    }
    let m = c_sample_media(w, p, uv, mip, jitter, turb_lod);
    if (m.extinction > cu.march2.z) {
      let ss = c_sun_sky_scalar(p);
      let n = normalize(p);
      let sun_od = c_march_od(p, cu.sun.yzw, i32(cu.sec.x), mip, jitter, turb_lod);
      var od = sun_od.x;
      if (h < cu.heights.x) {
        od += c_shadow_od(p, sun_od.y, cu.shf.x * c_remap01(dot(cu.sun.yzw, n), 0.1, 0.0), jitter, frag);
      }
      var radiance = ss[0] * c_multi_scattering(od, cos_theta);
      // ground bounce
      if (h < cu.heights.x && mip < 0.5) {
        let to_ground = c_march_od(p, -n, i32(cu.sec.y), mip, jitter, turb_lod).x;
        let g = c_sun_sky_ground((p - n * h) * METER_TO_LENGTH_UNIT, n);
        let ground_irr = g[1] + (1.0 - cu.misc0.x) * g[0];
        let bounced = 0.3 * C_RECIPROCAL_PI * ground_irr;
        radiance += bounced * exp(-to_ground) * C_RECIPROCAL_PI4 * cu.light.y;
      }
      let sky_gradient = dot(w.height_fraction * 0.5 + 0.5, m.weight);
      radiance += ss[1] * C_RECIPROCAL_PI4 * sky_gradient * cu.light.x;
      radiance *= m.scattering;
      radiance *= 1.0 - cu.light.z * exp(-m.extinction * cu.light.w);
      let tr = exp(-m.extinction * step);
      let ce = max(m.extinction, 1e-7);
      let si = (radiance - radiance * tr) / ce;
      radiance_integral += t_integral * si;
      t_integral *= tr;
      weighted_dist += dist * t_integral;
      t_sum += t_integral;
    }
    if (t_integral <= cu.march2.w) { break; }
    step *= pss;
    dist += step;
  }
  let front = select(-1.0, weighted_dist / t_sum, t_sum > 0.0);
  return CloudMarch(vec4<f32>(radiance_integral, c_remap01(t_integral, 1.0, cu.march2.w)), front);
}

fn c_march_shadow_length(origin: vec3<f32>, dir: vec3<f32>, near_far: vec2<f32>, jitter: f32, frag: vec2<f32>) -> f32 {
  var sl = 0.0;
  let max_dist = near_far.y - near_far.x;
  var step = cu.shl.y;
  var dist = step * jitter;
  var att = 1.0;
  for (var i = 0; i < i32(cu.shl.x); i++) {
    if (dist > max_dist) { break; }
    let p = dist * dir + origin;
    let od = c_shadow_od(p, 0.0, 0.0, jitter, frag);
    sl += (1.0 - exp(-od)) * step * att;
    step *= cu.march2.x;
    dist += step;
  }
  return sl;
}

fn c_haze(origin: vec3<f32>, dir: vec3<f32>, max_dist: f32, cos_theta: f32, sl: f32, ground: array<vec3<f32>, 2>) -> vec4<f32> {
  let modulation = c_remap01(cu.misc0.x, 0.2, 0.4);
  let cam_h = cu.heights.z;
  if (cam_h * modulation < 0.0) { return vec4<f32>(0.0); }
  let density = modulation * cu.det_rep.w * exp(-cam_h * cu.det_off.w);
  if (density < 1e-7) { return vec4<f32>(0.0); }
  let n0 = normalize(origin);
  let nh = (origin - dot(origin, dir) * dir) / c_bottom();
  let alpha = c_remap01(dot(n0, nh), 0.9, 1.0);
  let normal = mix(n0, nh, alpha);
  let angle = max(dot(normal, dir), 1e-5);
  let exponent = angle * cu.det_off.w;
  let linear_term = density / cu.det_off.w / angle;
  let exp_term = 1.0 - exp(-max_dist * exponent);
  let shadow_exp_term = 1.0 - exp(-min(max_dist, sl) * exponent);
  let od = exp_term * linear_term;
  let sod = max((exp_term - shadow_exp_term) * linear_term, 0.0);
  let tr = clamp(1.0 - exp(-od), 0.0, 1.0);
  let str = clamp(1.0 - exp(-sod), 0.0, 1.0);
  var inscatter = ground[0] * c_phase(cos_theta, 1.0) * str;
  inscatter += ground[1] * C_RECIPROCAL_PI4 * cu.light.x * tr;
  inscatter *= cu.turb.z / (cu.turb.w + cu.turb.z);
  return vec4<f32>(inscatter, tr);
}

// everything the clouds pass computes for a pixel before its derivatives
struct CloudPre { near_far: vec2<f32>, shadow_nf: vec2<f32>, haze_nf: vec2<f32>, origin: vec3<f32>, ground: bool, scene: bool }

fn c_pre(camera: vec3<f32>, dir: vec3<f32>, scene_dist: f32) -> CloudPre {
  let bottom = c_bottom();
  let r = length(camera);
  let mu = dot(camera, dir) / r;
  let ground = mu < 0.0 && r * r * (mu * mu - 1.0) + bottom * bottom >= 0.0;
  let hits = c_ray_sphere_both4(camera, dir, bottom + vec4<f32>(0.0, cu.min_int.w, cu.max_int.w, cu.heights.x));
  let cam_h = cu.heights.z;
  let near = cu.heights.w;
  var nf: vec2<f32>;
  if (cam_h < cu.min_int.w) {
    if (ground) { nf = vec2<f32>(-1.0); } else { nf = vec2<f32>(hits.second.y, min(hits.second.z, cu.march.w)); }
  } else if (cam_h < cu.max_int.w) {
    nf = vec2<f32>(near, select(hits.second.z, hits.first.y, ground));
  } else {
    nf = vec2<f32>(hits.first.z, select(hits.second.z, hits.first.y, ground));
  }
  var snf: vec2<f32>;
  if (cam_h < cu.heights.x) {
    snf = vec2<f32>(near, select(hits.second.w, hits.first.x, ground));
  } else {
    snf = vec2<f32>(hits.first.w, select(hits.second.w, hits.first.x, ground));
  }
  snf.y = min(snf.y, cu.shl.z);
  var hnf: vec2<f32>;
  if (cam_h < cu.max_int.w) {
    hnf = vec2<f32>(near, select(hits.second.z, hits.first.x, ground));
  } else {
    hnf = vec2<f32>(near, select(hits.second.z, hits.first.x, ground));
  }
  if (scene_dist > 0.0) {
    nf.y = min(nf.y, scene_dist);
    snf.y = min(snf.y, scene_dist);
    hnf.y = min(hnf.y, scene_dist);
  }
  let ig = any(nf < vec2<f32>(0.0));
  let is = nf.y < nf.x;
  return CloudPre(nf, snf, hnf, nf.x * dir + camera, ig, is);
}

struct CloudOut { color: vec4<f32>, shadow_length: f32 }

// clouds.frag main(); `camera` ECEF + correction (m), `mip`/`turb_lod` from the caller's
// derivatives, `frag` = gl_FragCoord.xy of the full render
fn clouds_pixel(camera: vec3<f32>, dir: vec3<f32>, pre: CloudPre, mip_in: f32, turb_lod: f32, frag: vec2<f32>) -> CloudOut {
  let cos_theta = dot(cu.sun.yzw, dir);
  let stbn = c_stbn(frag, i32(at.cloud.x));
  var color = vec4<f32>(0.0);
  var sl = 0.0;
  var hit = false;
  var snf = pre.shadow_nf;
  var hnf = pre.haze_nf;
  // vGroundIrradiance: scalar irradiance at the camera (clouds.vert)
  let ground_irr = c_sun_sky_scalar(camera);
  if (!pre.ground && !pre.scene) {
    var mip = mip_in * cu.shape_off.w;
    mip = mix(0.0, mip, min(1.0, 0.2 * cu.heights.z / cu.max_int.w));
    let cm = c_march_clouds(pre.origin, dir, pre.near_far, cos_theta, stbn, pow(2.0, mip), turb_lod, frag);
    color = cm.color;
    hit = cm.front >= 0.0;
    if (hit) {
      let front = pre.near_far.x + cm.front;
      snf.y = mix(snf.y, min(front, snf.y), color.a);
      if (all(snf >= vec2<f32>(0.0))) {
        sl = c_march_shadow_length(snf.x * dir + camera, dir, snf, stbn, frag);
      }
      hnf.y = mix(hnf.y, min(front, hnf.y), color.a);
      let front_pos = camera + front * dir;
      let ap = GetSkyLuminanceToPoint(camera * METER_TO_LENGTH_UNIT, front_pos * METER_TO_LENGTH_UNIT, sl * METER_TO_LENGTH_UNIT, cu.sun.yzw);
      color = vec4<f32>(color.rgb * ap.t + ap.l * color.a, color.a);
    }
  }
  if (!hit) {
    if (all(snf >= vec2<f32>(0.0))) {
      sl = c_march_shadow_length(snf.x * dir + camera, dir, snf, stbn, frag);
    }
  }
  let haze = c_haze(cu.heights.w * dir + camera, dir, hnf.y - hnf.x, cos_theta, sl, ground_irr);
  color = vec4<f32>(mix(color.rgb, haze.rgb, haze.a), color.a * (1.0 - haze.a) + haze.a);
  return CloudOut(color, sl * METER_TO_LENGTH_UNIT);
}

// the AP effect's ground cloud shadow: sun transmittance at a surface point
// (`pos_km` the AP's positionECEF in km, `rel` frame-relative world m)
fn clouds_ground_transmittance(pos_km: vec3<f32>, rel: vec3<f32>, jitter: f32, frag: vec2<f32>, radius: f32) -> f32 {
  let p = pos_km / METER_TO_LENGTH_UNIT;
  let to_top = c_ray_sphere_second(p, cu.sun.yzw, c_bottom() + cu.heights.x);
  if (to_top <= 0.0) { return 1.0; }
  let k = c_faded_cascade(rel, jitter);
  if (k < 0) { return 1.0; }
  let uv = c_cascade_uv(rel, k);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return 1.0; }
  var sum = 0.0;
  let phi = c_ign(frag) * 2.0 * PI;
  for (var i = 0; i < C_SHADOW_SAMPLES; i++) {
    let o = c_vogel(i, C_SHADOW_SAMPLES, phi);
    let s = c_bsm(uv + o * radius * cu.shf.y, k);
    sum += min(s.b, s.g * max(0.0, to_top - s.r));
  }
  return exp(-sum / f32(C_SHADOW_SAMPLES));
}
