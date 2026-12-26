// Live water: a port of the app's WaterEffect (src/render/WaterEffect.ts), run once per
// frame on the averaged frame before the lens blur. The app runs it in view space on its
// own frame; here uvs follow the GL convention (y up) and textures are read at (u, 1 - v).
// Colours are pre-exposed (the app runs it just before its PreExposure pass: everything
// here is linear in the colour, so only the sun irradiance needs the same gain).

struct WaterU {
  // tan(hfov/2), tan(vfov/2), width, height
  tan: vec4<f32>,
  // rows of view -> wave-anchor ENU (a fixed 0.1 degree cell); w: waveWind, waveTall, waveTurn (as WaterEffect.ts)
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
  // columns of view -> world rotation (cr0.w, cr1.w: a tilt-shift lens's shift); camera relative to the frame origin (w: shadowOn)
  cr0: vec4<f32>,
  cr1: vec4<f32>,
  cr2: vec4<f32>,
  cam_rel: vec4<f32>,
  sh_view0: mat4x4<f32>,
  sh_view1: mat4x4<f32>,
  // radius near, radius far, 1 / map size, pxAngle
  sh: vec4<f32>,
  // far near cascade, far far cascade, near plane, w: how fast light is lost to the air (1/m)
  sh_far: vec4<f32>,
  sh_shift: vec4<f32>,
  // x: building glass reflectivity (0 none, 1 physical, 2 mirror); user scales: y sun glint, z brightness of what is
  // mirrored; w: > 0 there is a panorama of the surroundings (times this)
  glass: vec4<f32>,
  // rows of view -> the panorama's frame (east, north, up)
  g2e0: vec4<f32>,
  g2e1: vec4<f32>,
  g2e2: vec4<f32>,
}
// the frame's glass (atmosphere.wgsl LightOut.glass) and what is around the camera, every direction
@group(0) @binding(7) var glass_tex: texture_2d<f32>;
@group(0) @binding(8) var mirror_tex: texture_2d<f32>;
@group(0) @binding(9) var mirror_smp: sampler;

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
  return vec3<f32>((n.x + u.cr0.w) * u.tan.x * z, (n.y + u.cr1.w) * u.tan.y * z, -z);
}
// view position -> uv and clip w (w <= 0: behind)
fn project(p: vec3<f32>) -> vec3<f32> {
  let w = -p.z;
  if (w <= 0.0) { return vec3<f32>(0.0, 0.0, w); }
  return vec3<f32>((p.x / (u.tan.x * w) - u.cr0.w) * 0.5 + 0.5, (p.y / (u.tan.y * w) - u.cr1.w) * 0.5 + 0.5, w);
}
fn to_enu(v: vec3<f32>) -> vec3<f32> { return vec3<f32>(dot(u.v2e0.xyz, v), dot(u.v2e1.xyz, v), dot(u.v2e2.xyz, v)); }
fn from_enu(e: vec3<f32>) -> vec3<f32> { return u.v2e0.xyz * e.x + u.v2e1.xyz * e.y + u.v2e2.xyz * e.z; }

fn shadow_cascade(slot: i32, to_sun: mat4x4<f32>, radius: f32, far: f32, shift: vec2<f32>, pw: vec3<f32>, slopeK: f32) -> vec2<f32> {
  let q = (to_sun * vec4<f32>(pw, 1.0)).xyz;
  let st = q.xy / (2.0 * radius) + 0.5;
  if (st.x < 0.003 || st.y < 0.003 || st.x > 0.997 || st.y > 0.997) { return vec2<f32>(1.0, 0.0); }
  let size = 1.0 / u.sh.z;
  let px = vec2<i32>(clamp(floor(vec2<f32>(st.x, 1.0 - st.y) * size), vec2<f32>(0.0), vec2<f32>(size - 1.0)));
  var z = 0.0;
  if (slot == 0) { z = textureLoad(shadow0, px, 0); } else { z = textureLoad(shadow1, px, 0); }
  let o = far - z * (far - u.sh_far.z);
  let texel = 2.0 * radius * u.sh.z;
  let lit = select(0.0, 1.0, z <= 0.0 || -q.z - (texel * (1.0 + 1.5 * slopeK) + 0.3) <= o);
  return vec2<f32>(lit, 1.0 - smoothstep(0.38, 0.465, max(abs(st.x - 0.5 - shift.x), abs(st.y - 0.5 - shift.y))));
}
fn sun_visible(p: vec3<f32>, nl: f32) -> f32 {
  if (u.cam_rel.w <= 0.0) { return 1.0; }
  // view -> frame-relative world
  let pw = u.cr0.xyz * p.x + u.cr1.xyz * p.y + u.cr2.xyz * p.z + u.cam_rel.xyz;
  let c = clamp(abs(nl), 0.05, 1.0);
  let slopeK = min(sqrt(1.0 - c * c) / c, 12.0);
  let n = shadow_cascade(0, u.sh_view0, u.sh.x, u.sh_far.x, u.sh_shift.xy, pw, slopeK);
  if (n.y >= 1.0) { return n.x; }
  let f = shadow_cascade(1, u.sh_view1, u.sh.y, u.sh_far.y, u.sh_shift.zw, pw, slopeK);
  return mix(mix(1.0, f.x, f.y), n.x, n.y);
}

// the clouds' shadow on the water (the AP's ground cloud shadow, clouds_ground.wgsl): the
// sun glint is direct sunlight, so it fades under a cloud like the lit ground
fn cloud_t(p: vec3<f32>, frag: vec2<f32>) -> f32 {
  if (cu.misc0.w < 0.5 || cu.misc0.w > 1.5) { return 1.0; }
  let pw = u.cr0.xyz * p.x + u.cr1.xyz * p.y + u.cr2.xyz * p.z + u.cam_rel.xyz;
  let pos_km = (pw + cu.origin.xyz + cu.alt_corr.xyz) * 0.001;
  return clouds_ground_transmittance(pos_km, pw, c_ign(frag), frag, 0.0);
}

// each wave's length factor, direction and phase: fixed numbers, because hashing them with
// sin() gave the viewport and the render engine different seas
var<private> WAVE_LEN: array<f32, 24> = array<f32, 24>(0.85000, 1.13363, 0.87643, 1.12612, 0.85242, 0.89421, 1.02773, 1.08800, 1.05241, 0.85722, 0.87700, 0.85102, 1.05270, 1.11782, 0.93150, 1.10518, 1.06636, 0.85959, 1.11134, 1.02639, 1.02176, 1.04957, 1.05435, 0.97165);
var<private> WAVE_ANG: array<f32, 24> = array<f32, 24>(-0.23425, 0.79207, 0.02797, -0.55063, 0.42387, -0.08921, -0.94589, 0.14223, -0.34453, 0.64253, -0.00269, -0.69319, 0.30471, -0.17353, 0.88957, 0.06461, -0.46815, 0.50381, -0.04729, -0.84630, 0.19944, -0.27470, 0.73372, 0.01103);
var<private> WAVE_PH: array<f32, 24> = array<f32, 24>(0.00000, 4.43424, 5.34110, 3.76211, 4.17471, 2.25045, 5.84238, 3.14839, 3.30327, 0.50452, 1.76230, 4.80314, 3.21271, 1.62090, 5.98418, 0.83692, 4.27810, 2.28560, 3.74966, 1.50769, 3.50431, 2.37051, 2.18384, 0.18243);
// whole-number hash of a cell: the same in the viewport and the render engine (sin() of large numbers was not)
fn cell_hash(p: vec2<f32>) -> f32 {
  let q = bitcast<vec2<u32>>(vec2<i32>(floor(p + 0.5))) * vec2<u32>(1597334673u, 3812015801u);
  return f32((q.x ^ q.y) * 1597334673u) * 2.3283064e-10;
}
/// the way wave i runs (xy) and how much of it there is (z), as WaterEffect.ts
fn wave_way(i: f32) -> vec3<f32> {
  if (u.v2e2.w < 0.0) { return vec3<f32>(u.wind.xy, 1.0); }
  let turn = 2.0 * PI_ / 18.0; let own = fract(i * 0.618); let q = u.v2e2.w / turn + own; let f = fract(q);
  let a = (floor(q) + 0.5 - own) * turn;
  return vec3<f32>(sin(a), cos(a), smoothstep(0.0, 0.3, f) * smoothstep(0.0, 0.3, 1.0 - f));
}
fn vnoise(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let a = cell_hash(i);
  let b = cell_hash(i + vec2<f32>(1.0, 0.0));
  let c = cell_hash(i + vec2<f32>(0.0, 1.0));
  let d = cell_hash(i + vec2<f32>(1.0, 1.0));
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

// What a pane mirrors (WaterEffect.ts mirrorAround, mirrorHit). First the surroundings: the panorama is seen from
// the camera and the ray starts at the wall, so assume it meets something about 250 m on.
fn mirror_around(p: vec3<f32>, R: vec3<f32>) -> vec3<f32> {
  let at = p + R * 250.0;
  let r = normalize(vec3<f32>(dot(u.g2e0.xyz, at), dot(u.g2e1.xyz, at), dot(u.g2e2.xyz, at)));
  return textureSampleLevel(mirror_tex, mirror_smp, vec2<f32>(atan2(r.y, r.x) / 6.2831853 + 0.5, asin(clamp(r.z, -1.0, 1.0)) / 3.14159265 + 0.5), 0.0).rgb * u.glass.w;
}
// the surface's facing at a point of the frame, from the distances around it (the flatter side of each pair)
fn facing_at(uv: vec2<f32>) -> vec3<f32> {
  let t = vec2<f32>(1.5) / u.tan.zw;
  let z = vz_at(uv);
  let p = view_at(uv, z);
  let x0 = uv - vec2<f32>(t.x, 0.0); let x1 = uv + vec2<f32>(t.x, 0.0); let y0 = uv - vec2<f32>(0.0, t.y); let y1 = uv + vec2<f32>(0.0, t.y);
  let zx0 = vz_at(x0); let zx1 = vz_at(x1); let zy0 = vz_at(y0); let zy1 = vz_at(y1);
  let dx = select(p - view_at(x0, zx0), view_at(x1, zx1) - p, abs(zx1 - z) < abs(zx0 - z));
  let dy = select(p - view_at(y0, zy0), view_at(y1, zy1) - p, abs(zy1 - z) < abs(zy0 - z));
  let n = cross(dx, dy);
  return n / max(length(n), 1e-9) * select(1.0, -1.0, dot(n, p) > 0.0);
}
// Then what stands in front of it, as far as the frame shows it. w: how much to trust it, falling to 0 towards the
// frame's edges, so nothing pops in or out as the camera moves.
fn mirror_hit(p0: vec3<f32>, R: vec3<f32>, dist: f32) -> vec4<f32> {
  var t = max(1.5, dist * 0.012);
  var was = 0.0;
  for (var i = 0; i < 44; i++) {
    let p = p0 + R * t;
    let c = project(p);
    if (c.z <= 0.0 || c.x < 0.0 || c.y < 0.0 || c.x > 1.0 || c.y > 1.0) { return vec4<f32>(0.0); }
    let z = vz_at(c.xy);
    if (!is_sky(z) && -p.z > z) {
      var a = was; var b = t;
      for (var k = 0; k < 6; k++) {
        let m = 0.5 * (a + b);
        let q = p0 + R * m;
        let zq = vz_at(project(q).xy);
        if (!is_sky(zq) && -q.z > zq) { b = m; } else { a = m; }
      }
      let q = p0 + R * b;
      let s = project(q).xy;
      let zq = vz_at(s);
      // on the surface, and on its front (behind an edge there is no telling what the ray meets)
      if (!is_sky(zq) && -q.z - zq < 1.0 + 0.015 * b) {
        let front = smoothstep(0.02, 0.2, -dot(facing_at(s), R));
        let e = min(s, 1.0 - s);
        return vec4<f32>(color_at(s), front * smoothstep(0.0, 0.16, min(e.x, e.y)) * (1.0 - mask_at(s)));
      }
    }
    was = t;
    t *= 1.13;
  }
  return vec4<f32>(0.0);
}

// Glass on building facades (WaterEffect.ts glassFacade): the light pass found the windows, in the
// facade photo or by the app's model (gl a: weight, rg: facing in ENU, b: by the model); they reflect
// the city and the sky by Fresnel and catch the sun.
fn glass_facade(inputColor: vec3<f32>, uv: vec2<f32>, zc: vec4<f32>, gl: vec4<f32>, fp: vec2<f32>) -> vec3<f32> {
  let glassK = u.glass.x;
  let g = min(gl.a, 1.0);
  let known = clamp(gl.b / gl.a, 0.0, 1.0);
  let viewPos = view_at(uv, zc.r);
  let dist = length(viewPos);
  let V = viewPos / dist;
  let upV = from_enu(vec3<f32>(0.0, 0.0, 1.0));
  let n = normalize(from_enu(vec3<f32>(gl.xy / gl.a + vec2<f32>(1e-6, 0.0), 0.0)));
  var cosV = dot(n, -V);
  if (cosV < 0.02) {
    if (known <= 0.0) { return inputColor; }
    cosV = 0.02;
  }
  let F = 0.04 + 0.96 * pow(1.0 - cosV, 5.0);
  let Fr = select(mix(F, 1.0, glassK - 1.0), F * glassK, glassK <= 1.0);
  let R = reflect(V, n);
  let p0 = viewPos + n * 0.3;
  let around = u.glass.w > 0.0;
  var refl: vec3<f32>;
  if (around) {
    refl = mirror_around(p0, R);
    if (known > 0.01) { let h = mirror_hit(p0, R, dist); refl = mix(refl, h.rgb, h.a * known); }
  } else {
    let hit = trace_hit(p0, R, dist);
    let miss = select(sky_toward(R, inputColor * 1.5), inputColor * 0.6, dot(R, upV) < 0.0);
    refl = select(miss, hit.col, hit.ok);
  }
  refl *= u.glass.z;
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
    glint = min(glint, vec3<f32>(2e4) * max(sunE.r, 1e-3)) * cloud_t(viewPos, fp) * exp(-u.sh_far.w * dist);
  }
  // (a dark pane keeps its colour: in shade the sum would take out more than there is)
  let body = max(inputColor - 0.04 * refl, select(vec3<f32>(0.0), 0.4 * inputColor, around)) / 0.96;
  let glass = body * (1.0 - Fr) + refl * Fr + glint * min(glassK, 1.0) * u.glass.y;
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
    if (u.glass.x > 0.0) {
      let gl = textureLoad(glass_tex, px, 0);
      if (gl.a > 0.01) { return vec4<f32>(glass_facade(inputColor, uv, zc, gl, fp.xy), 1.0); }
    }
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
    // (far out the map's sea has steps of a few metres, as WaterEffect.ts)
    let level = 1.0 - smoothstep(0.6, 2.0, abs(dot(separation, upV)) / (1.0 + dist * 0.001));
    support += level * mask_at(probe) * smoothstep(1.0, 6.0, length(separation));
  }
  m *= smoothstep(1.0, 2.8, support);
  if (m < 0.01) { return out0; }
  let cosI = max(dot(upV, -V), 0.05);

  var kindW = vec4<f32>(0.0);
  if (u.map_rect.w > 0.5) {
    let pM = u.cam_enu_m.xyz + vec3<f32>(dot(u.m2e0.xyz, viewPos), dot(u.m2e1.xyz, viewPos), dot(u.m2e2.xyz, viewPos));
    let mu = pM.xy / (2.0 * u.map_rect.z) + 0.5;
    // past the map the same water goes on, turning to open water further out (as WaterEffect.ts)
    kindW = textureSampleLevel(water_map, smp, clamp(mu, vec2<f32>(0.001), vec2<f32>(0.999)), 0.0) * (1.0 - smoothstep(1.0, 3.0, max(abs(mu.x - 0.5), abs(mu.y - 0.5)) * 2.0));
  }
  let ocean = u.cam_enu_m.w;
  let windSpeed = u.wind.z; let waveHeight = u.wind.w;
  let time = u.cam_enu.w;
  let wRiver = kindW.g; let wStill = kindW.b; let wHarb = kindW.a;
  let wOpen = max(0.0, 1.0 - wRiver - wStill - wHarb);
  let lpMax = wRiver * 3.5 + wStill * 1.0 + wHarb * 5.0 + wOpen * mix(16.0, 60.0, ocean);
  let sigK = wRiver * 0.55 + wStill * 0.2 + wHarb * 0.6 + wOpen * mix(1.1, 1.0, ocean);
  let waveWind = u.v2e0.w; let waveTall = u.v2e1.w;
  let lp = clamp(min(0.35 * waveWind * waveWind, lpMax), 0.5, 60.0) * mix(0.6, 1.0, min(waveTall, 1.0)) * (1.0 + 0.25 * max(waveTall - 1.0, 0.0));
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
    for (var j = 0; j < 3; j++) {
      let fj = f32(j);
      let way = wave_way(fj + 24.0);
      let sd = normalize(way.xy + vec2<f32>(-way.y, way.x) * 0.45);
      let lambda = 140.0 * pow(0.68, fj);
      let k = 2.0 * PI_ / lambda;
      let w = sqrt(9.81 * k);
      let ang = (fj - 1.0) * 0.12;
      let d = vec2<f32>(sd.x * cos(ang) - sd.y * sin(ang), sd.x * sin(ang) + sd.y * cos(ang));
      let cd = dot(d, vh);
      let foot = foot0 * sqrt(cd * cd * invCos2 + 1.0 - cd * cd);
      let vis = (1.0 - smoothstep(0.1, 0.2, foot / lambda)) * way.z;
      let a = 0.045 * sw * (1.0 - 0.22 * fj);
      slope += d * a * cos(k * dot(d, pE.xy + warp * 0.3) - w * time + fj * 2.1) * vis;
      unresolved += a * a * 0.5 * (1.0 - vis);
    }
  }
  var chop = vec2<f32>(0.0);
  var drawn = 0.0; var whole = 0.0;
  for (var i = 0; i < NW; i++) {
    let fi = f32(i);
    let lambda = lp * pow(0.84, fi) * WAVE_LEN[i];
    let k = 2.0 * PI_ / lambda;
    let w = sqrt(9.81 * k);
    let spread = mix(0.8, 1.6, fi / f32(NW - 1));
    let ang = WAVE_ANG[i] * spread;
    let way = wave_way(fi);
    let d = vec2<f32>(way.x * cos(ang) - way.y * sin(ang), way.x * sin(ang) + way.y * cos(ang));
    let ph = WAVE_PH[i];
    let cd = dot(d, vh);
    let foot = foot0 * sqrt(cd * cd * invCos2 + 1.0 - cd * cd);
    let vis = (1.0 - smoothstep(0.1, 0.2, foot / lambda)) * way.z;
    let a = amp * gust * mix(0.6, 1.3, fract(fi * 0.618 + 0.3));
    chop += d * a * cos(k * dot(d, pw) - w * time + ph) * vis;
    drawn += a * a * 0.5 * vis;
    whole += a * a * 0.5;
  }
  // the drawn sea fades out with its share of the whole (as WaterEffect.ts)
  let seen = smoothstep(0.1, 0.55, drawn / max(whole, 1e-9));
  slope += chop * seen;
  unresolved += whole - drawn * seen;
  let nE = normalize(vec3<f32>(-slope, 1.0));
  var n = normalize(from_enu(nE));
  if (dot(n, -V) < 0.02) { n = normalize(n + upV * (0.02 - dot(n, -V)) * 2.0); }
  let cosV = max(dot(n, -V), 1e-3);
  let F = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);

  let sgA = sqrt(0.5 * unresolved + 0.0002);
  // The same even spread of facets in every pixel (as WaterEffect.ts). Drawn at random per pixel they left
  // a grain that stayed put on the screen while the camera moved.
  let eV = from_enu(vec3<f32>(1.0, 0.0, 0.0));
  let nV = from_enu(vec3<f32>(0.0, 1.0, 0.0));
  let p0 = viewPos + upV * 0.3;
  var refl = vec3<f32>(0.0);
  var seenW = 0.0;
  for (var j = 0; j < 32; j++) {
    let a = f32(j) * 2.39996323;
    let q = (f32(j) + 0.5) / 32.0;
    let rad = sgA * sqrt(-2.0 * log(max(1.0 - q, 1e-4)));
    let nj = normalize(n - (eV * cos(a) + nV * sin(a)) * rad);
    var Rj = reflect(V, nj);
    if (dot(Rj, upV) < 0.0) { Rj = reflect(Rj, upV); }
    let hit = trace_hit(p0, Rj, dist);
    // a facet counts by how much of it the camera sees (as WaterEffect.ts)
    let wj = max(dot(nj, -V), 0.0) + 1e-3;
    refl += wj * select(sky_toward(Rj, inputColor * 1.5), hit.col, hit.ok);
    seenW += wj;
  }
  refl /= seenW;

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
    // (waves hide each other at a low angle, Smith: without that the sun's glint grew without end towards the horizon)
    glint = sunE * Fh * D * nl * 0.5 / ((cosV + sqrt(a2 + (1.0 - a2) * cosV * cosV)) * max(nl, 0.05)) * sun_visible(viewPos, dot(upV, L));
    glint = min(glint, vec3<f32>(6e4) * max(sunE.r, 1e-3)) * cloud_t(viewPos, fp.xy);
    // the haze in front of it (as WaterEffect.ts): without it far lakes were white slabs brighter than the sky
    glint *= exp(-u.sh_far.w * dist);
  }
  let reflectK = u.sun_e.w;
  let body = max(inputColor - 0.02 * refl, vec3<f32>(0.0)) / 0.98;
  let Fr = select(mix(F, 1.0, reflectK - 1.0), F * reflectK, reflectK <= 1.0);
  let water = body * (1.0 - Fr) + refl * Fr + glint * reflectK;
  return vec4<f32>(mix(inputColor, water, m), 1.0);
}
