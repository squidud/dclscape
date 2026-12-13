// Live water: a port of the app's WaterEffect (src/render/WaterEffect.ts), run once per
// frame on the averaged frame before the lens blur. The app runs it in view space on its
// own frame; here uvs follow the GL convention (y up) and textures are read at (u, 1 - v).
// Colours are pre-exposed (the app runs it just before its PreExposure pass: everything
// here is linear in the colour, so only the sun irradiance needs the same gain).

struct WaterU {
  // tan(hfov/2), tan(vfov/2), width, height
  tan: vec4<f32>,
  // rows of view -> wave-anchor ENU (a fixed 0.1 degree cell)
  v2e0: vec4<f32>,
  v2e1: vec4<f32>,
  v2e2: vec4<f32>,
  // camera in the wave-anchor ENU, w: time (s)
  cam_enu: vec4<f32>,
  // sun direction (view space), w: strength
  sun_view: vec4<f32>,
  // direct sun irradiance x pre-exposure, w: reflectK
  sun_e: vec4<f32>,
  // windDir (ENU, unit), windSpeed, waveHeight
  wind: vec4<f32>,
  // rows of view -> street-map ENU, camera there (w: ocean), map rect (z half size, w has map)
  m2e0: vec4<f32>,
  m2e1: vec4<f32>,
  m2e2: vec4<f32>,
  cam_enu_m: vec4<f32>,
  map_rect: vec4<f32>,
  // columns of view -> world rotation; camera relative to the frame origin (w: shadowOn)
  cr0: vec4<f32>,
  cr1: vec4<f32>,
  cr2: vec4<f32>,
  cam_rel: vec4<f32>,
  sh_view0: mat4x4<f32>,
  sh_view1: mat4x4<f32>,
  // radius near, radius far, 1 / map size, pxAngle
  sh: vec4<f32>,
  // far near cascade, far far cascade, near plane
  sh_far: vec4<f32>,
  // x: building glass reflectivity (0 none, 1 physical, 2 mirror)
  glass: vec4<f32>,
}

@group(0) @binding(0) var<uniform> u: WaterU;
@group(0) @binding(1) var frame_tex: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
@group(0) @binding(3) var vz_tex: texture_2d<f32>;
@group(0) @binding(4) var water_map: texture_2d<f32>;
@group(0) @binding(5) var shadow0: texture_depth_2d;
@group(0) @binding(6) var shadow1: texture_depth_2d;

const PI_: f32 = 3.14159265;

@vertex fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

fn to_px(uv: vec2<f32>) -> vec2<i32> {
  let s = vec2<f32>(uv.x, 1.0 - uv.y) * u.tan.zw;
  return vec2<i32>(clamp(floor(s), vec2<f32>(0.0), u.tan.zw - 1.0));
}
// view-axis distance at uv (>= 1e8: sky)
fn vz_at(uv: vec2<f32>) -> f32 { return textureLoad(vz_tex, to_px(uv), 0).r; }
fn mask_at(uv: vec2<f32>) -> f32 { return textureLoad(vz_tex, to_px(uv), 0).g; }
fn color_at(uv: vec2<f32>) -> vec3<f32> {
  let a = textureSampleLevel(frame_tex, smp, vec2<f32>(uv.x, 1.0 - uv.y), 0.0);
  return a.rgb / max(a.a, 1e-6);
}
fn is_sky(z: f32) -> bool { return z >= 1e8; }
fn view_at(uv: vec2<f32>, z: f32) -> vec3<f32> {
  let n = uv * 2.0 - 1.0;
  return vec3<f32>(n.x * u.tan.x * z, n.y * u.tan.y * z, -z);
}
// view position -> uv and clip w (w <= 0: behind)
fn project(p: vec3<f32>) -> vec3<f32> {
  let w = -p.z;
  if (w <= 0.0) { return vec3<f32>(0.0, 0.0, w); }
  return vec3<f32>(p.x / (u.tan.x * w) * 0.5 + 0.5, p.y / (u.tan.y * w) * 0.5 + 0.5, w);
}
fn to_enu(v: vec3<f32>) -> vec3<f32> { return vec3<f32>(dot(u.v2e0.xyz, v), dot(u.v2e1.xyz, v), dot(u.v2e2.xyz, v)); }
fn from_enu(e: vec3<f32>) -> vec3<f32> { return u.v2e0.xyz * e.x + u.v2e1.xyz * e.y + u.v2e2.xyz * e.z; }

fn shadow_cascade(slot: i32, to_sun: mat4x4<f32>, radius: f32, far: f32, pw: vec3<f32>, slopeK: f32) -> f32 {
  let q = (to_sun * vec4<f32>(pw, 1.0)).xyz;
  let st = q.xy / (2.0 * radius) + 0.5;
  if (st.x < 0.003 || st.y < 0.003 || st.x > 0.997 || st.y > 0.997) { return -1.0; }
  let size = 1.0 / u.sh.z;
  let px = vec2<i32>(clamp(floor(vec2<f32>(st.x, 1.0 - st.y) * size), vec2<f32>(0.0), vec2<f32>(size - 1.0)));
  var z = 0.0;
  if (slot == 0) { z = textureLoad(shadow0, px, 0); } else { z = textureLoad(shadow1, px, 0); }
  let o = far - z * (far - u.sh_far.z);
  let texel = 2.0 * radius * u.sh.z;
  return select(0.0, 1.0, z <= 0.0 || -q.z - (texel * (1.0 + 1.5 * slopeK) + 0.3) <= o);
}
fn sun_visible(p: vec3<f32>, nl: f32) -> f32 {
  if (u.cam_rel.w <= 0.0) { return 1.0; }
  // view -> frame-relative world
  let pw = u.cr0.xyz * p.x + u.cr1.xyz * p.y + u.cr2.xyz * p.z + u.cam_rel.xyz;
  let c = clamp(abs(nl), 0.05, 1.0);
  let slopeK = min(sqrt(1.0 - c * c) / c, 12.0);
  var v = shadow_cascade(0, u.sh_view0, u.sh.x, u.sh_far.x, pw, slopeK);
  if (v < 0.0) { v = shadow_cascade(1, u.sh_view1, u.sh.y, u.sh_far.y, pw, slopeK); }
  return select(v, 1.0, v < 0.0);
}

// the clouds' shadow on the water (the AP's ground cloud shadow, clouds_ground.wgsl): the
// sun glint is direct sunlight, so it fades under a cloud like the lit ground
fn cloud_t(p: vec3<f32>, frag: vec2<f32>) -> f32 {
  if (cu.misc0.w < 0.5 || cu.misc0.w > 1.5) { return 1.0; }
  let pw = u.cr0.xyz * p.x + u.cr1.xyz * p.y + u.cr2.xyz * p.z + u.cam_rel.xyz;
  let pos_km = (pw + cu.origin.xyz + cu.alt_corr.xyz) * 0.001;
  return clouds_ground_transmittance(pos_km, pw, c_ign(frag), frag, 0.0);
}

fn vnoise(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let a = fract(sin(dot(i, vec2<f32>(127.1, 311.7))) * 43758.5453);
  let b = fract(sin(dot(i + vec2<f32>(1.0, 0.0), vec2<f32>(127.1, 311.7))) * 43758.5453);
  let c = fract(sin(dot(i + vec2<f32>(0.0, 1.0), vec2<f32>(127.1, 311.7))) * 43758.5453);
  let d = fract(sin(dot(i + vec2<f32>(1.0, 1.0), vec2<f32>(127.1, 311.7))) * 43758.5453);
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y) * 2.0 - 1.0;
}

fn sky_toward(r: vec3<f32>, fallback: vec3<f32>) -> vec3<f32> {
  let c = project(r * 1e5);
  var s = select(vec2<f32>(0.5, 1.0), c.xy, c.z > 0.0);
  s.x = clamp(s.x, 0.002, 0.998);
  let y0 = clamp(s.y, 0.0, 0.998);
  let above = max(s.y - 0.998, 0.0);
  let darken = mix(1.0, 0.55, clamp(above * 0.8, 0.0, 1.0));
  for (var i = 0; i < 6; i++) {
    let y = mix(y0, 0.998, f32(i) / 5.0);
    if (is_sky(vz_at(vec2<f32>(s.x, y)))) { return color_at(vec2<f32>(s.x, y)) * darken; }
  }
  return fallback;
}

struct Hit { ok: bool, col: vec3<f32> }
fn trace_hit(p0: vec3<f32>, R: vec3<f32>, dist: f32) -> Hit {
  var t = max(1.0, dist * 0.01);
  for (var i = 0; i < 28; i++) {
    let p = p0 + R * t;
    let c = project(p);
    if (c.z <= 0.0) { return Hit(false, vec3<f32>(0.0)); }
    let s = c.xy;
    if (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0) { return Hit(false, vec3<f32>(0.0)); }
    let z = vz_at(s);
    if (!is_sky(z)) {
      let q = view_at(s, z);
      if (p.z < q.z && q.z - p.z < t * 0.35 + 2.0 && mask_at(s) < 0.5) { return Hit(true, color_at(s)); }
    }
    t *= 1.22;
  }
  return Hit(false, vec3<f32>(0.0));
}

// Glass on building facades (WaterEffect.ts glassFacade): the light pass found the windows
// in the facade photo (vz b: weight, a: the facade's azimuth in ENU); they reflect the city
// and the sky by Fresnel and catch the sun.
fn glass_facade(inputColor: vec3<f32>, uv: vec2<f32>, zc: vec4<f32>, fp: vec2<f32>) -> vec3<f32> {
  let glassK = u.glass.x;
  let g = zc.b;
  let viewPos = view_at(uv, zc.r);
  let dist = length(viewPos);
  let V = viewPos / dist;
  let upV = from_enu(vec3<f32>(0.0, 0.0, 1.0));
  let n = normalize(from_enu(vec3<f32>(cos(zc.a), sin(zc.a), 0.0)));
  let cosV = dot(n, -V);
  if (cosV < 0.02) { return inputColor; }
  let F = 0.04 + 0.96 * pow(1.0 - cosV, 5.0);
  let Fr = select(mix(F, 1.0, glassK - 1.0), F * glassK, glassK <= 1.0);
  let R = reflect(V, n);
  let hit = trace_hit(viewPos + n * 0.3, R, dist);
  let miss = select(sky_toward(R, inputColor * 1.5), inputColor * 0.6, dot(R, upV) < 0.0);
  let refl = select(miss, hit.col, hit.ok);
  var glint = vec3<f32>(0.0);
  let L = u.sun_view.xyz;
  let sunE = u.sun_e.xyz;
  if (dot(L, upV) > 0.0 && dot(n, L) > 0.0) {
    let H = normalize(L - V);
    let nh = max(dot(n, H), 0.0);
    let a2 = 0.004;
    let dd = nh * nh * (a2 - 1.0) + 1.0;
    let D = a2 / (PI_ * dd * dd);
    let Fh = 0.04 + 0.96 * pow(1.0 - max(dot(H, L), 0.0), 5.0);
    let nl = max(dot(n, L), 0.0);
    glint = sunE * Fh * D * nl / (4.0 * cosV * max(nl, 0.05)) * sun_visible(viewPos, nl);
    glint = min(glint, vec3<f32>(2e4) * max(sunE.r, 1e-3)) * cloud_t(viewPos, fp);
  }
  let body = max(inputColor - 0.04 * refl, vec3<f32>(0.0)) / 0.96;
  let glass = body * (1.0 - Fr) + refl * Fr + glint * min(glassK, 1.0);
  return mix(inputColor, glass, g);
}

@fragment fn fs_water(@builtin(position) fp: vec4<f32>) -> @location(0) vec4<f32> {
  let uv = vec2<f32>(fp.x / u.tan.z, 1.0 - fp.y / u.tan.w);
  let inputColor = color_at(uv);
  let out0 = vec4<f32>(inputColor, 1.0);
  let px = vec2<i32>(floor(fp.xy));
  let zc = textureLoad(vz_tex, px, 0);
  let strength = u.sun_view.w;
  var m = zc.g * strength;
  if (is_sky(zc.r)) { return out0; }
  if (m < 0.01) {
    if (u.glass.x > 0.0 && zc.b > 0.01) { return vec4<f32>(glass_facade(inputColor, uv, zc, fp.xy), 1.0); }
    return out0;
  }
  let viewPos = view_at(uv, zc.r);
  let dist = length(viewPos);
  let V = viewPos / dist;
  let pE = u.cam_enu.xyz + to_enu(viewPos);
  let upV = from_enu(vec3<f32>(0.0, 0.0, 1.0));
  var support = 0.0;
  for (var i = 0; i < 8; i++) {
    let angle = f32(i) * 0.78539816;
    let expected = viewPos + from_enu(vec3<f32>(cos(angle), sin(angle), 0.0)) * 48.0;
    let clip = project(expected);
    if (clip.z <= 0.0) { continue; }
    var probe = clip.xy;
    let delta = probe - uv;
    let edge = mix(uv, 1.0 - uv, step(vec2<f32>(0.0), delta));
    let limit = edge / max(abs(delta), vec2<f32>(1e-6));
    probe = uv + delta * min(1.0, 0.98 * min(limit.x, limit.y));
    let z = vz_at(probe);
    if (is_sky(z)) { continue; }
    let separation = view_at(probe, z) - viewPos;
    let level = 1.0 - smoothstep(0.6, 2.0, abs(dot(separation, upV)));
    support += level * mask_at(probe) * smoothstep(1.0, 6.0, length(separation));
  }
  m *= smoothstep(1.0, 2.8, support);
  if (m < 0.01) { return out0; }
  let cosI = max(dot(upV, -V), 0.05);

  var kindW = vec4<f32>(0.0);
  if (u.map_rect.w > 0.5) {
    let pM = u.cam_enu_m.xyz + vec3<f32>(dot(u.m2e0.xyz, viewPos), dot(u.m2e1.xyz, viewPos), dot(u.m2e2.xyz, viewPos));
    let mu = pM.xy / (2.0 * u.map_rect.z) + 0.5;
    if (mu.x > 0.0 && mu.y > 0.0 && mu.x < 1.0 && mu.y < 1.0) { kindW = textureSampleLevel(water_map, smp, mu, 0.0); }
  }
  let ocean = u.cam_enu_m.w;
  let windDir = u.wind.xy; let windSpeed = u.wind.z; let waveHeight = u.wind.w;
  let time = u.cam_enu.w;
  let wRiver = kindW.g; let wStill = kindW.b; let wHarb = kindW.a;
  let wOpen = max(0.0, 1.0 - wRiver - wStill - wHarb);
  let lpMax = wRiver * 3.5 + wStill * 1.0 + wHarb * 5.0 + wOpen * mix(16.0, 60.0, ocean);
  let sigK = wRiver * 0.55 + wStill * 0.2 + wHarb * 0.6 + wOpen * mix(1.1, 1.0, ocean);
  let lp = clamp(min(0.35 * windSpeed * windSpeed, lpMax), 0.5, 60.0) * mix(0.6, 1.0, min(waveHeight, 1.0)) * (1.0 + 0.25 * max(waveHeight - 1.0, 0.0));
  let sigma2 = (0.003 + 0.00512 * windSpeed) * waveHeight * waveHeight * sigK;
  let NW = 24;
  let amp = sqrt(2.0 * sigma2 / f32(NW));
  let foot0 = dist * u.sh.w;
  let vE = to_enu(V);
  let vh = select(vec2<f32>(1.0, 0.0), normalize(vE.xy), length(vE.xy) > 1e-4);
  let invCos2 = 1.0 / (cosI * cosI);
  let g = pE.xy / (lp * 9.0) + vec2<f32>(time * 0.013, -time * 0.009);
  let gust = 0.65 + 0.7 * (0.5 + 0.25 * (sin(g.x * 1.7 + sin(g.y * 1.3)) + sin(g.y * 2.1 - g.x * 0.9 + 1.7)));
  let warp = vec2<f32>(vnoise(pE.xy / (lp * 2.3)), vnoise(pE.xy / (lp * 2.1) + 17.0)) * lp * 0.35;
  let pw = pE.xy + warp;
  var slope = vec2<f32>(0.0);
  var unresolved = 0.0;
  let sw = ocean * wOpen * min(waveHeight, 2.0);
  if (sw > 0.0) {
    let sd = normalize(windDir + vec2<f32>(-windDir.y, windDir.x) * 0.45);
    for (var j = 0; j < 3; j++) {
      let fj = f32(j);
      let lambda = 140.0 * pow(0.68, fj);
      let k = 2.0 * PI_ / lambda;
      let w = sqrt(9.81 * k);
      let ang = (fj - 1.0) * 0.12;
      let d = vec2<f32>(sd.x * cos(ang) - sd.y * sin(ang), sd.x * sin(ang) + sd.y * cos(ang));
      let cd = dot(d, vh);
      let foot = foot0 * sqrt(cd * cd * invCos2 + 1.0 - cd * cd);
      let vis = 1.0 - smoothstep(0.1, 0.2, foot / lambda);
      let a = 0.045 * sw * (1.0 - 0.22 * fj);
      slope += d * a * cos(k * dot(d, pE.xy + warp * 0.3) - w * time + fj * 2.1) * vis;
      unresolved += a * a * 0.5 * (1.0 - vis);
    }
  }
  for (var i = 0; i < NW; i++) {
    let fi = f32(i);
    let lambda = lp * pow(0.84, fi) * mix(0.85, 1.15, fract(sin(fi * 3.17) * 917.3));
    let k = 2.0 * PI_ / lambda;
    let w = sqrt(9.81 * k);
    let spread = mix(0.8, 1.6, fi / f32(NW - 1));
    let ang = (fract(sin(fi * 12.9898) * 43758.5453) - 0.5) * 2.0 * spread;
    let d = vec2<f32>(windDir.x * cos(ang) - windDir.y * sin(ang), windDir.x * sin(ang) + windDir.y * cos(ang));
    let ph = fract(sin(fi * 78.233) * 12345.678) * 6.2831;
    let cd = dot(d, vh);
    let foot = foot0 * sqrt(cd * cd * invCos2 + 1.0 - cd * cd);
    let vis = 1.0 - smoothstep(0.1, 0.2, foot / lambda);
    let a = amp * gust * mix(0.6, 1.3, fract(fi * 0.618 + 0.3));
    slope += d * a * cos(k * dot(d, pw) - w * time + ph) * vis;
    unresolved += a * a * 0.5 * (1.0 - vis);
  }
  let nE = normalize(vec3<f32>(-slope, 1.0));
  var n = normalize(from_enu(nE));
  if (dot(n, -V) < 0.02) { n = normalize(n + upV * (0.02 - dot(n, -V)) * 2.0); }
  let cosV = max(dot(n, -V), 1e-3);
  let F = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);

  let sgA = sqrt(0.5 * unresolved + 0.0002);
  // GL fragment coordinates count rows from the bottom
  var h: u32 = u32(fp.x) * 1973u + (u32(u.tan.w) - 1u - u32(fp.y)) * 9277u;
  h = (h ^ (h >> 16u)) * 0x7feb352du; h = (h ^ (h >> 15u)) * 0x846ca68bu; h ^= h >> 16u;
  let rot = f32(h) * (6.2831 / 4294967296.0);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du; h ^= h >> 12u;
  let r2 = f32(h) / 4294967296.0;
  let eV = from_enu(vec3<f32>(1.0, 0.0, 0.0));
  let nV = from_enu(vec3<f32>(0.0, 1.0, 0.0));
  let p0 = viewPos + upV * 0.3;
  var refl = vec3<f32>(0.0);
  for (var j = 0; j < 4; j++) {
    let a = rot + f32(j) * 1.5708;
    let q = (f32(j) + fract(r2 + f32(j) * 0.618)) / 4.0;
    let rad = sgA * sqrt(-2.0 * log(max(1.0 - q, 1e-4)));
    let nj = normalize(n - (eV * cos(a) + nV * sin(a)) * rad);
    var Rj = reflect(V, nj);
    if (dot(Rj, upV) < 0.0) { Rj = reflect(Rj, upV); }
    let hit = trace_hit(p0, Rj, dist);
    refl += select(sky_toward(Rj, inputColor * 1.5), hit.col, hit.ok);
  }
  refl *= 0.25;

  let L = u.sun_view.xyz;
  var glint = vec3<f32>(0.0);
  let sunE = u.sun_e.xyz;
  if (dot(L, upV) > 0.0) {
    let H = normalize(L - V);
    let nh = max(dot(n, H), 0.0);
    let a2 = clamp(2.0 * unresolved + 0.25 * sigma2, 0.003, 0.25);
    let dd = nh * nh * (a2 - 1.0) + 1.0;
    let D = a2 / (PI_ * dd * dd);
    let Fh = 0.02 + 0.98 * pow(1.0 - max(dot(H, L), 0.0), 5.0);
    let nl = max(dot(n, L), 0.0);
    glint = sunE * Fh * D * nl / (4.0 * cosV * max(nl, 0.05)) * sun_visible(viewPos, dot(upV, L));
    glint = min(glint, vec3<f32>(6e4) * max(sunE.r, 1e-3)) * cloud_t(viewPos, fp.xy);
  }
  let reflectK = u.sun_e.w;
  let body = max(inputColor - 0.02 * refl, vec3<f32>(0.0)) / 0.98;
  let Fr = select(mix(F, 1.0, reflectK - 1.0), F * reflectK, reflectK <= 1.0);
  let water = body * (1.0 - Fr) + refl * Fr + glint * reflectK;
  return vec4<f32>(mix(inputColor, water, m), 1.0);
}
