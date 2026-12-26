// Port of the app's aerial perspective: @takram/three-atmosphere 0.19.1
// (aerialPerspectiveEffect.frag, sky.glsl, bruneton/common.glsl + runtime.glsl,
// Eric Bruneton's precomputed atmospheric scattering, BSD licence) with the
// app's own patches from atmospherePatch.ts (horizon band, ground-ray rings).
// Same defines as the app: COMBINED_SCATTERING_TEXTURES, HAS_HIGHER_ORDER_SCATTERING_TEXTURE,
// GROUND, SUN_LIGHT, SKY_LIGHT, TRANSMITTANCE, INSCATTER, SKY, SUN, MOON, HAS_NORMALS,
// CORRECT_GEOMETRIC_ERROR, METER_TO_LENGTH_UNIT 0.001 (lengths in km).
// Not yet: clouds (overlay, shadow, shadow length), sun shadows, lighting mask, stars.

const PI: f32 = 3.14159265358979323846;
const TRANSMITTANCE_TEXTURE_WIDTH: f32 = 256.0;
const TRANSMITTANCE_TEXTURE_HEIGHT: f32 = 64.0;
const SCATTERING_TEXTURE_R_SIZE: f32 = 32.0;
const SCATTERING_TEXTURE_MU_SIZE: f32 = 128.0;
const SCATTERING_TEXTURE_MU_S_SIZE: f32 = 32.0;
const SCATTERING_TEXTURE_NU_SIZE: f32 = 8.0;
const IRRADIANCE_TEXTURE_WIDTH: f32 = 64.0;
const IRRADIANCE_TEXTURE_HEIGHT: f32 = 16.0;
const METER_TO_LENGTH_UNIT: f32 = 0.001;

// AtmosphereParameters.DEFAULT (the app passes none), lengths in km
const SOLAR_IRRADIANCE: vec3<f32> = vec3<f32>(1.474, 1.8504, 1.91198);
const SUN_ANGULAR_RADIUS: f32 = 0.004675;
const BOTTOM_RADIUS: f32 = 6360.0;
const TOP_RADIUS: f32 = 6420.0;
const RAYLEIGH_SCATTERING: vec3<f32> = vec3<f32>(0.005802, 0.013558, 0.0331);
const MIE_SCATTERING: vec3<f32> = vec3<f32>(0.003996, 0.003996, 0.003996);
const MIE_PHASE_G: f32 = 0.8;
const MU_S_MIN: f32 = -0.4999999999999998;
// sunRadianceToRelativeLuminance / skyRadianceToRelativeLuminance
const SUN_L: vec3<f32> = vec3<f32>(1.2974946163191667, 0.9238892587295342, 0.877936935279534);
const SKY_L: vec3<f32> = vec3<f32>(1.5184762243168863, 0.941739297541823, 0.8625578365364781);

struct Atmos {
  // piece-target clip -> world (metres, relative to the frame origin)
  inv_vp: mat4x4<f32>,
  // frame origin, ECEF metres
  origin: vec4<f32>,
  // xyz camera position relative to the origin (metres), w pre-exposure gain
  cam_rel: vec4<f32>,
  // xyz sun direction (ECEF), w: 1 draws the sun disc
  sun: vec4<f32>,
  // xyz moon direction, w: moon angular radius (0 = no moon)
  moon: vec4<f32>,
  // xyz altitude correction (metres), w: geometric error correction amount
  alt_corr: vec4<f32>,
  // xyz ellipsoid radii (metres), w: albedo scale
  radii: vec4<f32>,
  // x: cos(sun angular radius), y: lunar radiance scale, z: sub-frame weight, w: 1 = lighting off (debug)
  misc: vec4<f32>,
  // xy: frame pixel of the piece target's (0,0), zw: piece target size
  piece: vec4<f32>,
  // --- city lights (the app's CityLightsEffect) ---
  // rows of world (ECEF) -> street-map ENU rotation
  enu0: vec4<f32>,
  enu1: vec4<f32>,
  enu2: vec4<f32>,
  // xyz street-map ENU origin relative to the frame origin, w: has map
  enu_rel: vec4<f32>,
  // strength * cdUnits, urban, urbanFar, streetOn
  c0: vec4<f32>,
  // occupancy, beta, skyGlow, pxAngle
  c1: vec4<f32>,
  // patOff.xy, minorRadius, map half size
  c2: vec4<f32>,
  // groundZ, groundOn
  c3: vec4<f32>,
  glow: vec4<f32>,
  fill: vec4<f32>,
  // --- stars (takram Stars, as the app draws them) ---
  // frame-relative world -> piece-target clip
  vp: mat4x4<f32>,
  // the piece without its margin: frame pixels x, y, w, h (the draw's viewport)
  inner: vec4<f32>,
  // rows of the star-catalogue -> world rotation
  star0: vec4<f32>,
  star1: vec4<f32>,
  star2: vec4<f32>,
  // x: radiance of a magnitude -2 star per covered pixel (0 = no stars), y: point size in pixels
  star_k: vec4<f32>,
  // --- cast sun shadows (the app's SunShadows + atmospherePatch dclSunVisibility) ---
  // frame-relative world -> each cascade's sun view (distance from the sun camera = -z)
  sh_view0: mat4x4<f32>,
  sh_view1: mat4x4<f32>,
  // radius near, radius far, 1 / map size, dclShadowOn (0 = off)
  sh: vec4<f32>,
  // far plane near cascade, far plane far cascade, near plane
  sh_far: vec4<f32>,
  // near xy, far zw: the wanted centre from the map's own, in map widths
  sh_shift: vec4<f32>,
  // x: STBN slice (the sub-frame) for the clouds, y: light shaft marches per sub-frame
  cloud: vec4<f32>,
  // --- fallen snow (the app's SnowEffect) ---
  // x: amount (0 = none), y: radians per pixel
  snow: vec4<f32>,
  // rows of world -> the noise frame's ENU (a fixed 0.1 degree cell), and its origin relative to the frame origin
  snow0: vec4<f32>,
  snow1: vec4<f32>,
  snow2: vec4<f32>,
  snow_rel: vec4<f32>,
  // --- lightning (the app's LightningPass comp): xyz world direction to the flash's glow, w ground lux
  flash0: vec4<f32>,
  // x sky glow cd/m^2, y sky fill cd/m^2, z cdUnits
  flash1: vec4<f32>,
  // xyz the up direction at the camera
  up: vec4<f32>,
  // x: windows found by the app's model are laid over the frame (glass.wgsl), y: even sheen of far walls,
  // z: how far off (m) every found wall had room
  glass: vec4<f32>,
}
@group(0) @binding(16) var glass_marks: texture_2d<f32>;
@group(0) @binding(17) var glass_panes: texture_2d<f32>;
@group(0) @binding(14) var water_map: texture_2d<f32>;
@group(0) @binding(12) var shadow0: texture_depth_2d;
@group(0) @binding(13) var shadow1: texture_depth_2d;

// x: 1 lit, 0 shadowed; y: how much this map counts here (0 outside, 1 well inside) (the depth maps are reversed-Z ortho: z = (far - dist) / (far - near))
fn dcl_cascade(slot: i32, to_sun: mat4x4<f32>, radius: f32, far: f32, shift: vec2<f32>, pos: vec3<f32>, n: vec3<f32>, slopeK: f32) -> vec2<f32> {
  let texel = 2.0 * radius * at.sh.z;
  let q = (to_sun * vec4<f32>(pos + n * texel * 1.5, 1.0)).xyz;
  let st = q.xy / (2.0 * radius) + 0.5;
  if (st.x < 0.003 || st.y < 0.003 || st.x > 0.997 || st.y > 0.997) { return vec2<f32>(1.0, 0.0); }
  let d = -q.z;
  let bias = texel * (0.75 + 1.5 * slopeK) + 0.2;
  let size = 1.0 / at.sh.z;
  let near = at.sh_far.z;
  var lit = 0.0;
  for (var i = -1; i <= 1; i++) {
    for (var j = -1; j <= 1; j++) {
      let t = st + vec2<f32>(f32(i), f32(j)) * at.sh.z;
      // GL texture rows count up from the bottom; ours from the top
      let px = vec2<i32>(clamp(floor(vec2<f32>(t.x, 1.0 - t.y) * size), vec2<f32>(0.0), vec2<f32>(size - 1.0)));
      var z = 0.0;
      if (slot == 0) { z = textureLoad(shadow0, px, 0); } else { z = textureLoad(shadow1, px, 0); }
      // z = 0: nothing drawn there (the app's cleared 0 = nothing between this texel and the sun)
      let o = far - z * (far - near);
      if (z <= 0.0 || d - bias <= o) { lit += 1.0; }
    }
  }
  return vec2<f32>(lit / 9.0, 1.0 - smoothstep(0.38, 0.465, max(abs(st.x - 0.5 - shift.x), abs(st.y - 0.5 - shift.y))));
}
fn dcl_sun_visibility(pos: vec3<f32>, n: vec3<f32>, nl: f32) -> f32 {
  if (at.sh.w <= 0.0) { return 1.0; }
  let c = clamp(abs(nl), 0.05, 1.0);
  let slopeK = min(sqrt(1.0 - c * c) / c, 12.0);
  // the sharp map blends into the wide one, and the wide one into no shadow at its far edge
  let a = dcl_cascade(0, at.sh_view0, at.sh.x, at.sh_far.x, at.sh_shift.xy, pos, n, slopeK);
  var v = a.x;
  if (a.y < 1.0) {
    let f = dcl_cascade(1, at.sh_view1, at.sh.y, at.sh_far.y, at.sh_shift.zw, pos, n, slopeK);
    v = mix(mix(1.0, f.x, f.y), a.x, a.y);
  }
  return mix(1.0, v, at.sh.w);
}
@group(0) @binding(9) var light_map: texture_2d<f32>;
@group(0) @binding(10) var bridge_map: texture_2d<f32>;
@group(0) @binding(11) var ground_map: texture_2d<f32>;

// all three maps were read back from WebGL bottom-up and uploaded as is, so GL
// uvs (v up) address them directly
fn ground_at(uv: vec2<f32>) -> vec4<f32> {
  // rgba32float is not filterable: bilinear by hand, as LinearFilter does
  let n = vec2<f32>(textureDimensions(ground_map));
  let f = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * n - 0.5;
  let i = floor(f); let t = f - i;
  let m = vec2<i32>(n) - 1;
  let a = vec2<i32>(clamp(i, vec2<f32>(0.0), vec2<f32>(m)));
  let b = vec2<i32>(clamp(i + 1.0, vec2<f32>(0.0), vec2<f32>(m)));
  let v00 = textureLoad(ground_map, a, 0); let v10 = textureLoad(ground_map, vec2<i32>(b.x, a.y), 0);
  let v01 = textureLoad(ground_map, vec2<i32>(a.x, b.y), 0); let v11 = textureLoad(ground_map, b, 0);
  return mix(mix(v00, v10, t.x), mix(v01, v11, t.x), t.y);
}
@group(0) @binding(15) var road_map: texture_2d<f32>;

// ---- fallen snow: a port of the app's SnowEffect. Whitens the photo colour before it is
// lit, on upward surfaces, broken up by world-anchored noise; not on open water, mapped
// roads (plowed: wet, a little darker) or half of the tree canopy ----
// whole-number hash of a cell: the same in the viewport and the render engine (sin() of large numbers was not)
fn s_hash(p: vec2<f32>) -> f32 {
  let q = bitcast<vec2<u32>>(vec2<i32>(floor(p + 0.5))) * vec2<u32>(1597334673u, 3812015801u);
  return f32((q.x ^ q.y) * 1597334673u) * 2.3283064e-10;
}
fn s_noise(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(s_hash(i), s_hash(i + vec2<f32>(1.0, 0.0)), u.x), mix(s_hash(i + vec2<f32>(0.0, 1.0)), s_hash(i + vec2<f32>(1.0, 1.0)), u.x), u.y) * 2.0 - 1.0;
}
// `rel` the surface point (frame-relative), `nw` its world normal, `wm` the water mask
fn snow_albedo(albedo: vec3<f32>, rel: vec3<f32>, nw: vec3<f32>, wm: f32) -> vec3<f32> {
  let a = at.snow.x;
  if (a <= 0.0) { return albedo; }
  let dist = length(rel - at.cam_rel.xyz);
  let n = normalize(nw);
  let up = dot(at.snow2.xyz, n);
  let d = rel - at.snow_rel.xyz;
  let pW = vec3<f32>(dot(at.snow0.xyz, d), dot(at.snow1.xyz, d), dot(at.snow2.xyz, d));
  let slope = smoothstep(mix(0.9, 0.5, a), mix(0.98, 0.78, a), up);
  let foot = dist * at.snow.y;
  let nz = 0.65 * s_noise(pW.xy / 21.0 + 3.1) + 0.35 * s_noise(pW.xy / 3.2) * (1.0 - smoothstep(0.6, 2.0, foot / 3.2));
  let patches = smoothstep(0.0, 0.35, a * 1.1 + nz * 0.3 - 0.15);
  var cover = slope * patches;
  let lum = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
  let leafy = step(albedo.r * 1.12, albedo.g) * step(albedo.b, albedo.g);
  cover *= 1.0 - 0.5 * leafy;
  cover *= 1.0 - wm;
  var road = 0.0;
  if (at.enu_rel.w > 0.5) {
    let pM = to_enu(rel - at.enu_rel.xyz);
    let mUv = pM.xy / (2.0 * at.c2.w) + 0.5;
    if (mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0) {
      let gZ = select(at.c3.x, ground_at(mUv).r, at.c3.y > 0.5);
      road = textureSampleLevel(road_map, lut_smp, mUv, 0.0).r * (1.0 - smoothstep(4.0, 8.0, pM.z - gZ));
    }
  }
  cover *= 1.0 - 0.95 * road;
  let opacity = mix(0.45, 1.0, smoothstep(0.05, 0.45, a));
  let shade = clamp(0.84 + 0.6 * lum, 0.84, 1.03);
  let snow = vec3<f32>(0.84, 0.87, 0.92) * shade;
  var c = mix(albedo, snow, cover * opacity);
  c *= 1.0 - 0.25 * road * smoothstep(0.0, 0.3, a);
  return c;
}

// the flash's light: on the sky (glow around the strike, above the horizon) and on surfaces
// (from the cloud deck above: roofs and ground most); scene units, added like the city lights
const FLASH_COLOR: vec3<f32> = vec3<f32>(0.85, 0.88, 1.0);
fn flash_sky(ray: vec3<f32>) -> vec3<f32> {
  if (at.flash0.w <= 0.0 && at.flash1.x <= 0.0) { return vec3<f32>(0.0); }
  let c = max(dot(ray, at.flash0.xyz), -1.0);
  let ang = acos(clamp(c, -1.0, 1.0));
  let above = smoothstep(-0.05, 0.15, dot(ray, at.up.xyz));
  return FLASH_COLOR * (at.flash1.x * exp(-ang * ang / 0.09) + at.flash1.y) * above * at.flash1.z;
}
fn flash_surface(albedo: vec3<f32>, nw: vec3<f32>) -> vec3<f32> {
  if (at.flash0.w <= 0.0 && at.flash1.x <= 0.0) { return vec3<f32>(0.0); }
  var up = 0.6;
  if (any(nw != vec3<f32>(0.0))) { up = dot(normalize(nw), at.up.xyz); }
  let k = mix(0.35, 1.0, clamp(up * 0.5 + 0.5, 0.0, 1.0));
  return albedo * FLASH_COLOR * (at.flash0.w * k / 3.14159265) * at.flash1.z;
}

// the window pattern's hash: as hash2 in src/render/CityLights.ts, without sin (sin of large
// numbers differs between backends, so engine renders lit other windows than the editor)
fn hash2(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  p3 = p3 + dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
// the pixel being shaded (set by fs_main), for the facade window detection
var<private> g_px: vec2<i32>;
fn fg_lum(p: vec2<i32>) -> f32 {
  let d = vec2<i32>(textureDimensions(g_albedo));
  return dot(textureLoad(g_albedo, clamp(p, vec2<i32>(0), d - 1), 0).rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}
// street-map ENU point -> piece-target pixel (for marching along a wall in the facade photo)
fn enu_to_px(e: vec3<f32>) -> vec2<f32> {
  let rel = at.enu0.xyz * e.x + at.enu1.xyz * e.y + at.enu2.xyz * e.z + at.enu_rel.xyz;
  let c = at.vp * vec4<f32>(rel, 1.0);
  let n = c.xy / c.w;
  return vec2<f32>((n.x * 0.5 + 0.5) * at.piece.z, (0.5 - n.y * 0.5) * at.piece.w);
}
fn fg_lumf(p: vec2<f32>) -> f32 { return fg_lum(vec2<i32>(floor(p))); }
// as facadeGlass.ts facadeWindowRect: x inside a window pane, y confidence the photo's windows
// were measured here, zw that window's centre from this pixel (metres along the wall tangent, up)
// as facadeGlass.ts fgLumV: the photo over one reference pixel, v pixels across
fn fg_lumv(p: vec2<f32>, v: f32) -> f32 {
  if (v < 1.5) { return fg_lumf(p); }
  if (v < 2.5) {
    let o = v * 0.25;
    return 0.25 * (fg_lumf(p + vec2<f32>(o, o)) + fg_lumf(p + vec2<f32>(o, -o)) + fg_lumf(p + vec2<f32>(-o, o)) + fg_lumf(p + vec2<f32>(-o, -o)));
  }
  // 3 x 3 over the reference pixel
  let o = v / 3.0;
  var a = 0.0;
  for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) { a += fg_lumf(p + vec2<f32>(f32(x), f32(y)) * o); } }
  return a / 9.0;
}
// as facadeGlass.ts: measured as if the frame were 720 px tall (rs = height / 720, at
// least 1), so a 4K render measures the facades the viewport does, as the viewport sees them
fn facade_window_rect(uH: vec2<f32>, uV: vec2<f32>, rs: f32, reflection: bool) -> vec4<f32> {
  let lH = length(uH); let lV = length(uV);
  var conf = smoothstep(2.0, 3.5, min(lH, lV) / rs);
  if (conf <= 0.0) { return vec4<f32>(0.0); }
  let v = rs;
  let base = vec2<f32>(g_px) + 0.5;
  let kH = max(rs, lH * 0.25); let kV = max(rs, lV * 0.25);
  let sH = uH / lH * kH; let sV = uV / lV * kV;
  let mH = 0.5 * kH / lH; let mV = 0.5 * kV / lV;
  let lum = fg_lumv(base, v);
  let eH = uH * 3.2; let eV = uV * 3.2;
  var s = lum; var s2 = lum * lum;
  for (var i = 0; i < 8; i++) {
    let an = f32(i) * 0.78539816;
    let lr = fg_lumv(base + eH * cos(an) + eV * sin(an), v);
    s += lr; s2 += lr * lr;
  }
  let mean = s / 9.0;
  let sd = sqrt(max(s2 / 9.0 - mean * mean, 0.0));
  conf = conf * smoothstep(0.05, 0.14, sd / max(mean, 0.02));
  if (conf <= 0.0) { return vec4<f32>(0.0); }
  let thr = mean * 0.86;
  var inPane = 1.0 - smoothstep(thr * 0.9, thr, lum);
  if (inPane < 1.0) {
    let l = fg_lumv(base - sH, v) < thr; let r = fg_lumv(base + sH, v) < thr;
    let dn = fg_lumv(base - sV, v) < thr; let up = fg_lumv(base + sV, v) < thr;
    if (select((l && r) || (dn && up), l && r && dn && up, reflection)) { inPane = 1.0; }
    else if (!reflection && (l || r || dn || up) && lum < mean * 0.98) { inPane = max(inPane, 1.0 - smoothstep(mean * 0.9, mean * 0.98, lum)); }
  }
  if (inPane <= 0.0) { return vec4<f32>(0.0, conf, 0.0, 0.0); }
  var a = 0.0; var b = 0.0; var c = 0.0; var d = 0.0;
  var oa = true; var ob = true; var oc = true; var od = true;
  for (var i = 1; i <= 24; i++) {
    let f = f32(i);
    if (oa) { if (fg_lumv(base - sH * f, v) < thr) { a = f; } else { oa = false; } }
    if (ob) { if (fg_lumv(base + sH * f, v) < thr) { b = f; } else { ob = false; } }
    if (oc) { if (fg_lumv(base - sV * f, v) < thr) { c = f; } else { oc = false; } }
    if (od) { if (fg_lumv(base + sV * f, v) < thr) { d = f; } else { od = false; } }
    if (!(oa || ob || oc || od)) { break; }
  }
  let w = (a + b + 1.0) * mH; let h = (c + d + 1.0) * mV;
  let tallOk = h >= 0.6 && h <= 3.4 && !(oc || od) && (c + d + 1.0) * kV >= 3.0 * rs;
  let wideOk = w >= 0.35 && (a + b + 1.0) * kH >= 3.0 * rs;
  let ribbon = oa || ob || w > 6.0;
  if (!tallOk || !wideOk) { return vec4<f32>(0.0); }
  return vec4<f32>(inPane, conf, select((b - a) * 0.5 * mH, 0.0, ribbon), (d - c) * 0.5 * mV);
}

fn to_enu(v: vec3<f32>) -> vec3<f32> { return vec3<f32>(dot(at.enu0.xyz, v), dot(at.enu1.xyz, v), dot(at.enu2.xyz, v)); }

// light added by the city: `rel` the surface point and `ray` the view ray (world,
// frame-relative); `base` the lit colour (the app reads it as albedo); `nw` the world
// normal (zero = none). sky = true: horizon glow only.
// Is there a building at this point (ENU, the street map's frame)? As city_light decides it for
// the night windows: inside the mapped area only along streets, beyond it by how urban the area
// is. Glass uses it too, so rock faces (Monument Valley, canyon walls) are not taken for glass.
fn built_up_at(pE: vec3<f32>) -> f32 {
  let hasMap = at.enu_rel.w > 0.5;
  if (!hasMap) { return 1.0; } // no street map: glass as before (the night windows need the map anyway)
  let mUv = pE.xy / (2.0 * at.c2.w) + 0.5;
  let inMap = mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0;
  let uEdge = ground_at(clamp(mUv, vec2<f32>(0.5 - 0.36), vec2<f32>(0.5 + 0.36))).g;
  let uLoc = select(max(uEdge, at.c0.z), uEdge, inMap && length(pE.xy) < 2200.0);
  var mapped = 0.0;
  var built = 0.0;
  if (inMap) {
    built = clamp(textureSampleLevel(light_map, lut_smp, mUv, 0.0).a, 0.0, 1.0);
    mapped = 1.0 - smoothstep(at.c2.z * 0.85, at.c2.z, length(pE.xy));
  }
  var b = mix(smoothstep(0.12, 0.4, uLoc), built, mapped);
  if (inMap) { b *= 1.0 - textureSampleLevel(bridge_map, lut_smp, mUv, 0.0).r; }
  return b;
}

// Too narrow for a room behind it: antennas, spires, masts, poles (CityLights.ts thinHere). Along the wall both
// sides must end within 8 m altogether, with sky or something well behind next to them; within 14 m far above
// the street, where the feet of big masts are wider than that and no building is so narrow.
fn thin_here(pE: vec3<f32>, nE: vec3<f32>, hG: f32) -> bool {
  let most = mix(7.5, 13.5, smoothstep(120.0, 200.0, hG));
  let nh = normalize(vec3<f32>(nE.xy, 0.0) + vec3<f32>(1e-5, 0.0, 0.0));
  let tw = vec3<f32>(-nh.y, nh.x, 0.0);
  var wide = 0.0;
  for (var side = -1.0; side < 2.0; side += 2.0) {
    var ended = false;
    for (var i = 1; i <= 9; i++) {
      let e = pE + tw * (side * 1.5 * f32(i));
      let p = enu_to_px(e);
      if (p.x < 0.0 || p.y < 0.0 || p.x >= at.piece.z || p.y >= at.piece.w) { return false; }
      let r = rel_at(vec2<i32>(floor(p)));
      let there = at.enu0.xyz * e.x + at.enu1.xyz * e.y + at.enu2.xyz * e.z + at.enu_rel.xyz;
      if (r.w < 0.5 || length(r.xyz - at.cam_rel.xyz) > length(there - at.cam_rel.xyz) + 8.0) { ended = true; break; }
      wide += 1.5;
      if (wide > most) { return false; }
    }
    if (!ended) { return false; }
  }
  return true;
}

// One window's light, black when it is dark (CityLights.ts windowLight).
fn window_light(ci: vec2<f32>, blk: vec2<f32>, office: f32, pF: f32) -> vec3<f32> {
  let floorOn = step(hash2(vec2<f32>(ci.y * 0.917, 3.7) + blk * 7.31), pF);
  if (hash2(ci + blk * 13.17) > mix(0.04, 0.8, floorOn)) { return vec3<f32>(0.0); }
  // colours and spread from night photos (as CityLights.ts, 2026-12-12)
  let hb = hash2(ci * 1.37 + blk);
  var bright = mix(0.25, 1.9, hb * hb);
  let hc = hash2(ci + 3.3);
  var cRes = vec3<f32>(1.0, 0.6, 0.72);
  if (hc < 0.5) { cRes = vec3<f32>(1.0, 0.48, 0.16); }
  else if (hc < 0.66) { cRes = vec3<f32>(1.0, 0.36, 0.08); bright = bright * 0.45; }
  else if (hc < 0.86) { cRes = vec3<f32>(1.0, 0.7, 0.42); }
  else if (hc < 0.96) { cRes = vec3<f32>(0.9, 0.95, 1.0); }
  else if (hc < 0.985) { cRes = vec3<f32>(0.55, 0.68, 1.0); }
  let hk = hash2(blk + 2.9);
  var cOff = vec3<f32>(1.0, 0.62, 0.3);
  if (hk < 0.45) { cOff = vec3<f32>(1.0, 0.88, 0.62); }
  else if (hk < 0.8) { cOff = vec3<f32>(0.82, 0.92, 1.0); }
  cOff = cOff * mix(vec3<f32>(0.93), vec3<f32>(1.07), vec3<f32>(hash2(ci + 7.7), hash2(ci + 8.1), hash2(ci + 8.9)));
  if (hash2(blk + 4.4) < 0.33) { cOff = cOff * vec3<f32>(0.82, 1.0, 0.9); }
  let lw3 = vec3<f32>(0.2126, 0.7152, 0.0722);
  return mix(cRes / dot(cRes, lw3) * 25.0, cOff / dot(cOff, lw3) * 70.0, office) * bright;
}

// Windows smaller than a pixel: points, wholly lit or dark, as many as up close (CityLights.ts farLight).
fn far_light(g: vec2<f32>, fw: vec2<f32>, blk: vec2<f32>, office: f32, pF: f32, share: f32, lod: f32, whole: f32) -> vec3<f32> {
  let cs = vec2<f32>(exp2(lod), exp2(max(0.0, lod - 1.0)));
  var c = floor(g / cs); let f = fract(g / cs);
  for (var i = 0; i < 12; i++) {
    let l = lod - f32(i);
    if (l < 0.5) { break; }
    let h = hash2(c * 1.731 + blk * 3.1 + l * 7.0);
    c = vec2<f32>(c.x * 2.0 + step(0.5, h), select(c.y, c.y * 2.0 + step(0.5, fract(h * 2.0)), l > 1.5));
  }
  if (hash2(c * 1.91 + blk * 2.3 + 5.5) > share) { return vec3<f32>(0.0); }
  let edge = clamp((0.5 - abs(f - 0.5)) / max(fw / cs, vec2<f32>(1e-3)) + 0.5, vec2<f32>(0.0), vec2<f32>(1.0));
  return window_light(c, blk, office, pF) * mix(1.0, edge.x * edge.y, whole);
}

fn city_light(rel: vec3<f32>, ray: vec3<f32>, base: vec3<f32>, nw: vec3<f32>, sky: bool) -> vec3<f32> {
  let k = at.c0.x;
  let urban = at.c0.y;
  if (k <= 0.0 || urban <= 0.0) { return vec3<f32>(0.0); }
  let dirE = to_enu(ray);
  let skyGlow = at.c1.z;
  if (sky) {
    let el = asin(clamp(dirE.z, -1.0, 1.0));
    return at.glow.rgb * (skyGlow * urban * exp(-max(el, 0.0) / 0.12)) * k;
  }
  let viewv = rel - at.cam_rel.xyz;
  let dist = length(viewv);
  let T = exp(-at.c1.y * dist);
  let pE = to_enu(rel - at.enu_rel.xyz);
  var nE = vec3<f32>(0.0, 0.0, 1.0);
  if (any(nw != vec3<f32>(0.0))) { nE = normalize(to_enu(nw)); }
  let albedo = base;
  let lumA = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
  let hasMap = at.enu_rel.w > 0.5;
  let half_ = at.c2.w;
  let mUv = pE.xy / (2.0 * half_) + 0.5;
  let inMap = mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0;
  var gZ = at.c3.x;
  if (at.c3.y > 0.5 && inMap) { gZ = ground_at(mUv).r; }
  let uEdge = ground_at(clamp(mUv, vec2<f32>(0.5 - 0.36), vec2<f32>(0.5 + 0.36))).g;
  var uLoc = 0.0;
  if (hasMap) { uLoc = select(max(uEdge, at.c0.z), uEdge, inMap && length(pE.xy) < 2200.0); }
  let hG = pE.z - gZ;
  var Emap = vec3<f32>(0.0);
  var mapped = 0.0;
  var built = 0.0;
  if (hasMap && inMap) {
    let m = textureSampleLevel(light_map, lut_smp, mUv, 0.0);
    Emap = m.rgb;
    built = clamp(m.a, 0.0, 1.0);
    mapped = 1.0 - smoothstep(at.c2.z * 0.85, at.c2.z, length(pE.xy));
  }
  var builtUp = mix(smoothstep(0.12, 0.4, uLoc), built, mapped);
  if (hasMap && inMap) { builtUp *= 1.0 - textureSampleLevel(bridge_map, lut_smp, mUv, 0.0).r; }
  let Eg = Emap + at.fill.rgb * (uLoc * (1.4 * (1.0 - mapped) + 0.15));
  var atStreet = 1.0 - smoothstep(4.0, 12.0, hG);
  let face = 0.4 * exp(-max(hG, 0.0) / 15.0);
  if (hasMap && inMap && at.glow.w > 0.0) {
    // a bridge's lamps light its deck, however high, and not the water far below it
    let bridge = textureSampleLevel(bridge_map, lut_smp, mUv, 0.0).r;
    let z_w = pE.z + dot(pE.xy, pE.xy) / 12742000.0 - at.fill.w;
    let wet = min(1.0, 2.0 * textureSampleLevel(water_map, lut_smp, mUv, 0.0).r) * (1.0 - smoothstep(at.glow.w, at.glow.w + 0.8, abs(z_w)));
    let over_water = z_w - at.glow.w;
    let deck = smoothstep(2.0, 4.0, over_water) * (1.0 - smoothstep(75.0, 95.0, over_water));
    atStreet = mix(atStreet, max(atStreet * (1.0 - wet), deck), bridge);
  }
  var E = Eg * mix(face, atStreet, smoothstep(0.35, 0.75, nE.z)) * at.c0.w;
  let water = step(albedo.r + 0.02, albedo.b) * step(albedo.g * 0.6, albedo.b) * (1.0 - smoothstep(0.12, 0.3, lumA)) * smoothstep(0.75, 0.9, nE.z);
  E *= 1.0 - 0.95 * water;
  var L = albedo * E / 3.14159265;

  let vertical = 1.0 - smoothstep(0.18, 0.32, abs(nE.z));
  let leafy = step(albedo.r * 1.12, albedo.g) * step(albedo.b, albedo.g);
  // windows found by the app's model (CityLights.ts GLASS_MAP)
  var known = 0.0; var glassHere = 0.0;
  var gm = vec4<f32>(0.0);
  if (at.glass.x > 0.5) {
    gm = textureLoad(glass_marks, g_px, 0);
    known = smoothstep(0.02, 0.3, gm.g) * (1.0 - smoothstep(at.glass.z * 0.86, at.glass.z, dist));
    glassHere = clamp(gm.r / max(gm.g, 1e-4), 0.0, 1.0);
    // low walls on which next to no glass was found (glassRects.ts BARE) get the drawn windows
    known *= 1.0 - smoothstep(0.3, 0.7, -textureLoad(glass_panes, g_px, 0).b / max(gm.g, 1e-4)) * (1.0 - smoothstep(25.0, 40.0, hG));
  }
  // (a wall known to have no window here has no light either)
  if (vertical > 0.0 && hG > 3.0 && (leafy < 0.5 || known > 0.5) && water < 0.5 && builtUp > 0.01 && (known < 0.99 || glassHere > 0.004) && !thin_here(pE, nE, hG)) {
    let q = pE.xy + at.c2.xy;
    let along = select(q.x, q.y, abs(nE.x) > abs(nE.y));
    let blk = floor(q / 40.0);
    let hAbs = pE.z + dot(pE.xy, pE.xy) / 12742000.0;
    let r1 = hash2(blk); let r2 = hash2(blk + 17.3); let r3 = hash2(blk + 5.1); let r4 = hash2(blk + 9.7);
    let office = step(0.62, r3);
    let floorH = select(mix(2.9, 3.4, r1), mix(3.6, 4.3, r1), office > 0.5);
    let bay = select(mix(1.8, 3.0, r2), mix(1.2, 1.8, r2), office > 0.5);
    let cell = vec2<f32>(along / bay, hAbs / floorH);
    var ci = floor(cell); let cf = fract(cell);
    let cosI = max(abs(dot(nE, -dirE)), 0.25);
    let fw = vec2<f32>(dist * at.c1.w / cosI) / vec2<f32>(bay, floorH);
    let halfWin = select(vec2<f32>(0.22, 0.22), vec2<f32>(0.38, 0.23), office > 0.5);
    let cWin = vec2<f32>(0.5, 0.56);
    let inW = smoothstep(halfWin + fw, halfWin - fw, abs(cf - cWin));
    var win = inW.x * inW.y;
    // the photo's pane, when measured: lit state and colour from the cell of its centre
    let nh = normalize(vec3<f32>(nE.xy, 0.0) + vec3<f32>(1e-5, 0.0, 0.0));
    let p0 = enu_to_px(pE);
    let uH = enu_to_px(pE + vec3<f32>(-nh.y, nh.x, 0.0) * 0.5) - p0;
    let uV = enu_to_px(pE + vec3<f32>(0.0, 0.0, 0.5)) - p0;
    var fr = vec4<f32>(0.0);
    // (with the model's windows the rest keep the drawn grid: panes measured from the picture shift as the camera moves)
    if (at.glass.x < 0.5) { fr = facade_window_rect(uH, uV, max(1.0, at.c3.z / 720.0), false); }
    if (fr.y > 0.5) {
      let qc = pE.xy + vec2<f32>(-nh.y, nh.x) * fr.z + at.c2.xy;
      ci = floor(vec2<f32>(select(qc.x, qc.y, abs(nE.x) > abs(nE.y)) / bay, (hAbs + fr.w) / floorH));
    }
    // each of the model's panes is lit or dark as a whole, by the cell its middle is in; where the glass
    // runs on (a band of windows, a glass wall) the drawn grid divides it, that way only
    var share = 1.0;
    var cg = cell;
    if (known > 0.0) {
      let pn = textureLoad(glass_panes, g_px, 0);
      let has = step(vec2<f32>(0.5), pn.ba / max(gm.g, 1e-4));
      let to_mid = pn.rg / max(pn.ba, vec2<f32>(1e-4)) * has;
      let qc = pE.xy + vec2<f32>(-nh.y, nh.x) * to_mid.x + at.c2.xy;
      cg = vec2<f32>(select(qc.x, qc.y, abs(nE.x) > abs(nE.y)) / bay, (hAbs + to_mid.y) / floorH);
      let gap = mix(inW, vec2<f32>(1.0), has);
      if (known > 0.5) { ci = floor(cg); }
      let open = mix(2.0 * halfWin, vec2<f32>(1.0), has);
      share = open.x * open.y * glassHere;
      win = mix(win, gap.x * gap.y * smoothstep(0.05, 0.95, glassHere), known);
      fr.y *= 1.0 - known;
    }
    let act = r4 * r4 * 2.2;
    let occ = clamp(at.c1.x * select(1.0, 0.6, office > 0.5) * act, 0.0, 0.84);
    let pF = clamp((occ - 0.04) / 0.76, 0.0, 1.0);
    let lamp = window_light(ci, blk, office, pF);
    let one = mix(lamp * win, lamp * fr.x, fr.y);
    let fpx = max(max(fw.x, fw.y), 1e-3);
    let lodF = max(0.0, log2(fpx * 1.5));
    let lod0 = floor(lodF);
    let cover = mix(4.0 * halfWin.x * halfWin.y, share, known);
    let on = select(cell, cg, known > 0.5);
    let whole = select(1.0, 0.0, known > 0.5);
    let avg = clamp((fpx - 0.3) / 0.5, 0.0, 1.0);
    var light = one;
    if (avg > 0.0) {
      let cs1 = vec2<f32>(exp2(lod0 + 1.0), exp2(lod0));
      let turn = 0.1 + 0.8 * hash2(floor(on / cs1) * 2.17 + blk * 1.7 + lod0);
      let own = 0.1 + 0.8 * hash2(floor(on) * 2.61 + blk * 1.3);
      let t = smoothstep(turn - 0.1, turn + 0.1, lodF - lod0);
      var far = vec3<f32>(0.0);
      if (t < 1.0) { far += (1.0 - t) * far_light(on, fw, blk, office, pF, cover, lod0, whole); }
      if (t > 0.0) { far += t * far_light(on, fw, blk, office, pF, cover, lod0 + 1.0, whole); }
      light = mix(one, far, smoothstep(own - 0.1, own + 0.1, avg));
    }
    let glass = mix(1.0, 0.55, smoothstep(0.1, 0.45, lumA) * (1.0 - known));
    L += light * glass * vertical * smoothstep(3.0, 6.0, hG) * builtUp;
  }
  let inscatter = at.glow.rgb * skyGlow * urban * 0.3 * (1.0 - T);
  return (L * T + inscatter) * k;
}

@group(0) @binding(0) var<uniform> at: Atmos;
@group(0) @binding(1) var g_albedo: texture_2d<f32>;
@group(0) @binding(2) var g_normal: texture_2d<f32>;
@group(0) @binding(3) var g_depth: texture_depth_2d;
@group(0) @binding(4) var lut_smp: sampler;
@group(0) @binding(5) var transmittance_texture: texture_2d<f32>;
@group(0) @binding(6) var scattering_texture: texture_3d<f32>;
@group(0) @binding(7) var irradiance_texture: texture_2d<f32>;
@group(0) @binding(8) var higher_order_scattering_texture: texture_3d<f32>;

fn ClampCosine(mu: f32) -> f32 { return clamp(mu, -1.0, 1.0); }
fn ClampDistance(d: f32) -> f32 { return max(d, 0.0); }
fn ClampRadius(r: f32) -> f32 { return clamp(r, BOTTOM_RADIUS, TOP_RADIUS); }
fn SafeSqrt(a: f32) -> f32 { return sqrt(max(a, 0.0)); }

fn DistanceToTopAtmosphereBoundary(r: f32, mu: f32) -> f32 {
  let discriminant = r * r * (mu * mu - 1.0) + TOP_RADIUS * TOP_RADIUS;
  return ClampDistance(-r * mu + SafeSqrt(discriminant));
}
fn DistanceToBottomAtmosphereBoundary(r: f32, mu: f32) -> f32 {
  let discriminant = r * r * (mu * mu - 1.0) + BOTTOM_RADIUS * BOTTOM_RADIUS;
  return ClampDistance(-r * mu - SafeSqrt(discriminant));
}
fn RayIntersectsGround(r: f32, mu: f32) -> bool {
  return mu < 0.0 && r * r * (mu * mu - 1.0) + BOTTOM_RADIUS * BOTTOM_RADIUS >= 0.0;
}
fn GetTextureCoordFromUnitRange(x: f32, texture_size: f32) -> f32 {
  return 0.5 / texture_size + x * (1.0 - 1.0 / texture_size);
}
fn GetTransmittanceTextureUvFromRMu(r: f32, mu: f32) -> vec2<f32> {
  let H = sqrt(TOP_RADIUS * TOP_RADIUS - BOTTOM_RADIUS * BOTTOM_RADIUS);
  let rho = SafeSqrt(r * r - BOTTOM_RADIUS * BOTTOM_RADIUS);
  let d = DistanceToTopAtmosphereBoundary(r, mu);
  let d_min = TOP_RADIUS - r;
  let d_max = rho + H;
  let x_mu = (d - d_min) / (d_max - d_min);
  let x_r = rho / H;
  return vec2<f32>(GetTextureCoordFromUnitRange(x_mu, TRANSMITTANCE_TEXTURE_WIDTH),
                   GetTextureCoordFromUnitRange(x_r, TRANSMITTANCE_TEXTURE_HEIGHT));
}
fn GetTransmittanceToTopAtmosphereBoundary(r: f32, mu: f32) -> vec3<f32> {
  let uv = GetTransmittanceTextureUvFromRMu(r, mu);
  return textureSampleLevel(transmittance_texture, lut_smp, uv, 0.0).rgb;
}
fn GetTransmittance(r: f32, mu: f32, d: f32, ray_r_mu_intersects_ground: bool) -> vec3<f32> {
  let r_d = ClampRadius(sqrt(d * d + 2.0 * r * mu * d + r * r));
  let mu_d = ClampCosine((r * mu + d) / r_d);
  if (ray_r_mu_intersects_ground) {
    return min(GetTransmittanceToTopAtmosphereBoundary(r_d, -mu_d) /
               GetTransmittanceToTopAtmosphereBoundary(r, -mu), vec3<f32>(1.0));
  } else {
    return min(GetTransmittanceToTopAtmosphereBoundary(r, mu) /
               GetTransmittanceToTopAtmosphereBoundary(r_d, mu_d), vec3<f32>(1.0));
  }
}
fn GetTransmittanceToSun(r: f32, mu_s: f32) -> vec3<f32> {
  let sin_theta_h = BOTTOM_RADIUS / r;
  let cos_theta_h = -sqrt(max(1.0 - sin_theta_h * sin_theta_h, 0.0));
  return GetTransmittanceToTopAtmosphereBoundary(r, mu_s) *
      smoothstep(-sin_theta_h * SUN_ANGULAR_RADIUS, sin_theta_h * SUN_ANGULAR_RADIUS, mu_s - cos_theta_h);
}
fn RayleighPhaseFunction(nu: f32) -> f32 {
  let k = 3.0 / (16.0 * PI);
  return k * (1.0 + nu * nu);
}
fn MiePhaseFunction(g: f32, nu: f32) -> f32 {
  let k = 3.0 / (8.0 * PI) * (1.0 - g * g) / (2.0 + g * g);
  return k * (1.0 + nu * nu) / pow(1.0 + g * g - 2.0 * g * nu, 1.5);
}
fn GetScatteringTextureUvwzFromRMuMuSNu(r: f32, mu: f32, mu_s: f32, nu: f32, ray_r_mu_intersects_ground: bool) -> vec4<f32> {
  let H = sqrt(TOP_RADIUS * TOP_RADIUS - BOTTOM_RADIUS * BOTTOM_RADIUS);
  let rho = SafeSqrt(r * r - BOTTOM_RADIUS * BOTTOM_RADIUS);
  let u_r = GetTextureCoordFromUnitRange(rho / H, SCATTERING_TEXTURE_R_SIZE);
  let r_mu = r * mu;
  let discriminant = r_mu * r_mu - r * r + BOTTOM_RADIUS * BOTTOM_RADIUS;
  var u_mu: f32;
  if (ray_r_mu_intersects_ground) {
    let d = -r_mu - SafeSqrt(discriminant);
    let d_min = r - BOTTOM_RADIUS;
    let d_max = rho;
    var x = 0.0;
    if (d_max != d_min) { x = (d - d_min) / (d_max - d_min); }
    u_mu = 0.5 - 0.5 * GetTextureCoordFromUnitRange(x, SCATTERING_TEXTURE_MU_SIZE / 2.0);
  } else {
    let d = -r_mu + SafeSqrt(discriminant + H * H);
    let d_min = TOP_RADIUS - r;
    let d_max = rho + H;
    u_mu = 0.5 + 0.5 * GetTextureCoordFromUnitRange((d - d_min) / (d_max - d_min), SCATTERING_TEXTURE_MU_SIZE / 2.0);
  }
  let d = DistanceToTopAtmosphereBoundary(BOTTOM_RADIUS, mu_s);
  let d_min = TOP_RADIUS - BOTTOM_RADIUS;
  let d_max = H;
  let a = (d - d_min) / (d_max - d_min);
  let D = DistanceToTopAtmosphereBoundary(BOTTOM_RADIUS, MU_S_MIN);
  let A = (D - d_min) / (d_max - d_min);
  let u_mu_s = GetTextureCoordFromUnitRange(max(1.0 - a / A, 0.0) / (1.0 + a), SCATTERING_TEXTURE_MU_S_SIZE);
  let u_nu = (nu + 1.0) / 2.0;
  return vec4<f32>(u_nu, u_mu_s, u_mu, u_r);
}
fn GetIrradianceTextureUvFromRMuS(r: f32, mu_s: f32) -> vec2<f32> {
  let x_r = (r - BOTTOM_RADIUS) / (TOP_RADIUS - BOTTOM_RADIUS);
  let x_mu_s = mu_s * 0.5 + 0.5;
  return vec2<f32>(GetTextureCoordFromUnitRange(x_mu_s, IRRADIANCE_TEXTURE_WIDTH),
                   GetTextureCoordFromUnitRange(x_r, IRRADIANCE_TEXTURE_HEIGHT));
}
fn GetIrradiance(r: f32, mu_s: f32) -> vec3<f32> {
  return textureSampleLevel(irradiance_texture, lut_smp, GetIrradianceTextureUvFromRMuS(r, mu_s), 0.0).rgb;
}
fn GetExtrapolatedSingleMieScattering(scattering: vec4<f32>) -> vec3<f32> {
  if (scattering.r < 1e-5) { return vec3<f32>(0.0); }
  return scattering.rgb * scattering.a / scattering.r *
      (RAYLEIGH_SCATTERING.r / MIE_SCATTERING.r) * (MIE_SCATTERING / RAYLEIGH_SCATTERING);
}
struct Scat { s: vec3<f32>, mie: vec3<f32> }
fn GetCombinedScattering(r: f32, mu: f32, mu_s: f32, nu: f32, g: bool) -> Scat {
  let uvwz = GetScatteringTextureUvwzFromRMuMuSNu(r, mu, mu_s, nu, g);
  let tex_coord_x = uvwz.x * (SCATTERING_TEXTURE_NU_SIZE - 1.0);
  let tex_x = floor(tex_coord_x);
  let lerp = tex_coord_x - tex_x;
  let uvw0 = vec3<f32>((tex_x + uvwz.y) / SCATTERING_TEXTURE_NU_SIZE, uvwz.z, uvwz.w);
  let uvw1 = vec3<f32>((tex_x + 1.0 + uvwz.y) / SCATTERING_TEXTURE_NU_SIZE, uvwz.z, uvwz.w);
  let combined = textureSampleLevel(scattering_texture, lut_smp, uvw0, 0.0) * (1.0 - lerp) +
                 textureSampleLevel(scattering_texture, lut_smp, uvw1, 0.0) * lerp;
  return Scat(combined.rgb, GetExtrapolatedSingleMieScattering(combined));
}
fn GetScattering(r: f32, mu: f32, mu_s: f32, nu: f32, g: bool) -> vec3<f32> {
  let uvwz = GetScatteringTextureUvwzFromRMuMuSNu(r, mu, mu_s, nu, g);
  let tex_coord_x = uvwz.x * (SCATTERING_TEXTURE_NU_SIZE - 1.0);
  let tex_x = floor(tex_coord_x);
  let lerp = tex_coord_x - tex_x;
  let uvw0 = vec3<f32>((tex_x + uvwz.y) / SCATTERING_TEXTURE_NU_SIZE, uvwz.z, uvwz.w);
  let uvw1 = vec3<f32>((tex_x + 1.0 + uvwz.y) / SCATTERING_TEXTURE_NU_SIZE, uvwz.z, uvwz.w);
  return (textureSampleLevel(higher_order_scattering_texture, lut_smp, uvw0, 0.0) * (1.0 - lerp) +
          textureSampleLevel(higher_order_scattering_texture, lut_smp, uvw1, 0.0) * lerp).rgb;
}

struct Radiance { l: vec3<f32>, t: vec3<f32> }

// GetSkyRadiance (shadow_length 0), in relative luminance
fn GetSkyLuminance(camera_in: vec3<f32>, view_ray: vec3<f32>, shadow_length: f32, sun_direction: vec3<f32>) -> Radiance {
  var camera = camera_in;
  var r = length(camera);
  var rmu = dot(camera, view_ray);
  let distance_to_top = -rmu - SafeSqrt(rmu * rmu - r * r + TOP_RADIUS * TOP_RADIUS);
  if (distance_to_top > 0.0) {
    camera = camera + view_ray * distance_to_top;
    r = TOP_RADIUS;
    rmu += distance_to_top;
  } else if (r > TOP_RADIUS) {
    return Radiance(vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let mu = rmu / r;
  let mu_s = dot(camera, sun_direction) / r;
  let nu = dot(view_ray, sun_direction);
  let g = RayIntersectsGround(r, mu);
  var transmittance = vec3<f32>(0.0);
  if (!g) { transmittance = GetTransmittanceToTopAtmosphereBoundary(r, mu); }
  var sc: Scat;
  if (shadow_length == 0.0) {
    sc = GetCombinedScattering(r, mu, mu_s, nu, g);
  } else {
    // light shafts (Bruneton eq. 18; takram: only single scattering is shadowed)
    let d = shadow_length;
    let r_p = ClampRadius(sqrt(d * d + 2.0 * r * mu * d + r * r));
    let mu_p = (r * mu + d) / r_p;
    let mu_s_p = (r * mu_s + d * nu) / r_p;
    sc = GetCombinedScattering(r_p, mu_p, mu_s_p, nu, g);
    let st = GetTransmittance(r, mu, shadow_length, g);
    let ho = GetScattering(r_p, mu_p, mu_s_p, nu, g);
    sc.s = (sc.s - ho) * st + ho;
    sc.mie = sc.mie * st;
  }
  let l = sc.s * RayleighPhaseFunction(nu) + sc.mie * MiePhaseFunction(MIE_PHASE_G, nu);
  return Radiance(l * SKY_L, transmittance);
}

fn ClosestPointOnRay(camera: vec3<f32>, point: vec3<f32>) -> vec3<f32> {
  let ray = point - camera;
  let t = clamp(-dot(camera, ray) / dot(ray, ray), 0.0, 1.0);
  return camera + t * ray;
}
fn RaySphereIntersections(camera: vec3<f32>, direction: vec3<f32>, radius: f32) -> vec2<f32> {
  let b = 2.0 * dot(direction, camera);
  let c = dot(camera, camera) - radius * radius;
  let discriminant = b * b - 4.0 * c;
  let Q = sqrt(discriminant);
  return vec2<f32>(-b - Q, -b + Q) * 0.5;
}

// GetSkyRadianceToPoint as the app runs it: takram's, renamed ...Raw by
// atmospherePatch.ts, with the ground-ray fix (dcl_S / dcl_M) inside
fn GetSkyRadianceToPointRaw(camera_in: vec3<f32>, point_in: vec3<f32>, shadow_length: f32, sun_direction: vec3<f32>) -> Radiance {
  var camera = camera_in;
  var point = point_in;
  if (length(ClosestPointOnRay(camera, point)) > TOP_RADIUS) {
    return Radiance(vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let view_ray = normalize(point - camera);
  // ClipAtBottomAtmosphere (eps 0)
  {
    let r_camera = length(camera);
    let r_point = length(point);
    let camera_below = r_camera < BOTTOM_RADIUS;
    let point_below = r_point < BOTTOM_RADIUS;
    let t = RaySphereIntersections(camera, view_ray, BOTTOM_RADIUS);
    let intersection = camera + view_ray * select(t.x, t.y, camera_below);
    if (camera_below) { camera = intersection; }
    if (point_below) { point = intersection; }
    if (camera_below && point_below) {
      return Radiance(vec3<f32>(0.0), vec3<f32>(1.0));
    }
  }
  var r = length(camera);
  var rmu = dot(camera, view_ray);
  let distance_to_top = -rmu - SafeSqrt(rmu * rmu - r * r + TOP_RADIUS * TOP_RADIUS);
  if (distance_to_top > 0.0) {
    camera = camera + view_ray * distance_to_top;
    r = TOP_RADIUS;
    rmu += distance_to_top;
  }
  var mu = rmu / r;
  let mu_s = dot(camera, sun_direction) / r;
  let nu = dot(view_ray, sun_direction);
  var d = length(point - camera);
  let g = RayIntersectsGround(r, mu);
  if (!g) {
    let mu_horizon = -SafeSqrt(1.0 - (BOTTOM_RADIUS * BOTTOM_RADIUS) / (r * r));
    mu = max(mu, mu_horizon + 0.004);
  }
  let transmittance = GetTransmittance(r, mu, d, g);
  let sc = GetCombinedScattering(r, mu, mu_s, nu, g);
  var scattering = sc.s;
  var single_mie_scattering = sc.mie;
  let dcl_S = scattering;
  let dcl_M = single_mie_scattering;
  d = max(d - shadow_length, 0.0);
  let r_p = ClampRadius(sqrt(d * d + 2.0 * r * mu * d + r * r));
  let mu_p = (r * mu + d) / r_p;
  let mu_s_p = (r * mu_s + d * nu) / r_p;
  let sp = GetCombinedScattering(r_p, mu_p, mu_s_p, nu, g);
  var shadow_transmittance = transmittance;
  if (shadow_length > 0.0) { shadow_transmittance = GetTransmittance(r, mu, d, g); }
  let higher_order_scattering = GetScattering(r, mu, mu_s, nu, g);
  let single_scattering = scattering - higher_order_scattering;
  let higher_order_scattering_p = GetScattering(r_p, mu_p, mu_s_p, nu, g);
  let single_scattering_p = sp.s - higher_order_scattering_p;
  scattering = single_scattering - shadow_transmittance * single_scattering_p +
      higher_order_scattering - transmittance * higher_order_scattering_p;
  single_mie_scattering = single_mie_scattering - shadow_transmittance * sp.mie;
  single_mie_scattering = GetExtrapolatedSingleMieScattering(vec4<f32>(scattering, single_mie_scattering.r));
  // DCLScape patch (ground-hitting rays)
  if (g) {
    let dcl_dg = DistanceToBottomAtmosphereBoundary(r, mu);
    let dcl_Tg = GetTransmittance(r, mu, dcl_dg, true);
    let dcl_k = clamp((vec3<f32>(1.0) - transmittance) / max(vec3<f32>(1.0) - dcl_Tg, vec3<f32>(1e-6)), vec3<f32>(0.0), vec3<f32>(1.0));
    // no direct sun on the last shadow_length of the ray (under clouds)
    let dcl_ks = clamp((vec3<f32>(1.0) - shadow_transmittance) / max(vec3<f32>(1.0) - dcl_Tg, vec3<f32>(1e-6)), vec3<f32>(0.0), vec3<f32>(1.0));
    scattering = (dcl_S - higher_order_scattering) * dcl_ks + higher_order_scattering * dcl_k;
    single_mie_scattering = dcl_M * dcl_ks;
  }
  // Hack to avoid rendering artifacts when the sun is below the horizon.
  single_mie_scattering = single_mie_scattering * smoothstep(0.0, 0.01, mu_s);
  let l = scattering * RayleighPhaseFunction(nu) + single_mie_scattering * MiePhaseFunction(MIE_PHASE_G, nu);
  return Radiance(l, transmittance);
}

// after sunset, the haze in front of near things above the horizon (atmospherePatch.ts dclNearHaze)
fn near_haze(sky: Radiance, camera: vec3<f32>, up: vec3<f32>, h: vec3<f32>, r: f32, d: f32, sun: vec3<f32>) -> Radiance {
  let w = (1.0 - smoothstep(-0.02, 0.02, dot(up, sun))) * (1.0 - smoothstep(8.0, 25.0, d)); // (lengths here are kilometres)
  if (w <= 0.0) { return sky; }
  let rl = max(r, BOTTOM_RADIUS + 0.2);
  let mu = -SafeSqrt(1.0 - (BOTTOM_RADIUS * BOTTOM_RADIUS) / (rl * rl)) - 0.03;
  let cam = up * rl;
  let v = mu * up + SafeSqrt(1.0 - mu * mu) * h;
  let low = GetSkyRadianceToPointRaw(cam, cam + v * DistanceToBottomAtmosphereBoundary(rl, mu) * 0.999, 0.0, sun);
  let near = low.l * clamp((vec3<f32>(1.0) - sky.t) / max(vec3<f32>(1.0) - low.t, vec3<f32>(1e-6)), vec3<f32>(0.0), vec3<f32>(1.0));
  return Radiance(mix(sky.l, near, w), sky.t);
}

// the app's wrapper (atmospherePatch.ts: horizon band), then * SKY_L
fn GetSkyLuminanceToPoint(camera: vec3<f32>, point: vec3<f32>, shadow_length: f32, sun_direction: vec3<f32>) -> Radiance {
  let r = length(camera);
  let d = length(point - camera);
  var o: Radiance;
  if (r >= TOP_RADIUS || d < 0.001) {
    o = GetSkyRadianceToPointRaw(camera, point, shadow_length, sun_direction);
  } else {
    let up = camera / r;
    let v = (point - camera) / d;
    let mu = dot(up, v);
    let muH = -SafeSqrt(1.0 - (BOTTOM_RADIUS * BOTTOM_RADIUS) / (r * r));
    let band = 0.018;
    let blend = 0.012;
    let muSky = muH + 0.006;
    var h = v - mu * up;
    let hl = length(h);
    if (hl > 1e-6) { h = h / hl; } else { h = normalize(cross(up, vec3<f32>(0.0, 0.0, 1.0))); }
    if (mu >= muSky || mu < muH - band - blend) {
      o = GetSkyRadianceToPointRaw(camera, point, shadow_length, sun_direction);
      if (mu >= muSky) { o = near_haze(o, camera, up, h, r, d, sun_direction); }
    } else {
      let vSky = muSky * up + SafeSqrt(1.0 - muSky * muSky) * h;
      let sky = near_haze(GetSkyRadianceToPointRaw(camera, camera + vSky * d, shadow_length, sun_direction), camera, up, h, r, d, sun_direction);
      let k = smoothstep(muH - band - blend, muH - band, mu);
      if (k >= 1.0) {
        o = sky;
      } else {
        let raw = GetSkyRadianceToPointRaw(camera, point, shadow_length, sun_direction);
        o = Radiance(mix(raw.l, sky.l, k), mix(raw.t, sky.t, k));
      }
    }
  }
  return Radiance(o.l * SKY_L, o.t);
}

fn GetSolarLuminance() -> vec3<f32> {
  return SOLAR_IRRADIANCE / (PI * SUN_ANGULAR_RADIUS * SUN_ANGULAR_RADIUS) * SUN_L;
}

fn intersectSphere(ray: vec3<f32>, point: vec3<f32>, radius: f32) -> f32 {
  let P = -point;
  let PoR = dot(P, ray);
  let D = dot(P, P) - radius * radius;
  return -PoR - sqrt(PoR * PoR - D);
}
fn orenNayarDiffuse(L: vec3<f32>, V: vec3<f32>, N: vec3<f32>) -> f32 {
  let NoL = dot(N, L);
  let NoV = dot(N, V);
  let s = dot(L, V) - NoL * NoV;
  let t = mix(1.0, max(NoL, NoV), step(0.0, s));
  return max(0.0, NoL) * (0.62406015 + 0.41284404 * s / t);
}

// sky.glsl getSkyRadiance (shadow length 0)
fn getSkyRadiance(camera: vec3<f32>, ray: vec3<f32>, shadow_length: f32, sun: vec3<f32>, fragment_angle: f32) -> vec3<f32> {
  let s = GetSkyLuminance(camera, ray, shadow_length, sun);
  var radiance = s.l;
  if (at.sun.w > 0.5) {
    let view_dot_sun = dot(ray, sun);
    if (view_dot_sun > at.misc.x) {
      let angle = acos(clamp(view_dot_sun, -1.0, 1.0));
      let antialias = smoothstep(SUN_ANGULAR_RADIUS, SUN_ANGULAR_RADIUS - fragment_angle, angle);
      radiance += s.t * GetSolarLuminance() * antialias;
    }
  }
  let moon_r = at.moon.w;
  if (moon_r > 0.0) {
    let moon = at.moon.xyz;
    let intersection = intersectSphere(ray, moon, moon_r);
    if (intersection > 0.0) {
      let normal = normalize(moon - ray * intersection);
      let diffuse = orenNayarDiffuse(-sun, ray, normal);
      let view_dot_moon = dot(ray, moon);
      let angle = acos(clamp(view_dot_moon, -1.0, 1.0));
      let antialias = smoothstep(moon_r, moon_r - fragment_angle, angle);
      let lunar = SOLAR_IRRADIANCE * 0.000002 / (PI * moon_r * moon_r) * SUN_L;
      radiance += s.t * lunar * at.misc.y * diffuse * antialias;
    }
  }
  return radiance;
}

@vertex fn vs_light(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

// one sub-frame of one piece: light the G-buffer and add it, weighted, into the frame
// ---- water mask (the app's WaterMaskPass), from the photo colours, normals and mapped water ----
// frame-relative world position of piece-target pixel px (None: sky)
fn rel_at(px: vec2<i32>) -> vec4<f32> {
  let d = textureLoad(g_depth, px, 0);
  if (d <= 0.0) { return vec4<f32>(0.0); }
  let tp = vec2<f32>(px) + 0.5;
  let ndc = vec2<f32>(tp.x / at.piece.z * 2.0 - 1.0, 1.0 - tp.y / at.piece.w * 2.0);
  let w = at.inv_vp * vec4<f32>(ndc, d, 1.0);
  return vec4<f32>(w.xyz / w.w, 1.0);
}

// Match WaterEffect.ts: use only nearby points on the same wall for the photo's
// background statistics. The pane detector uses the projected wall axes as well.
fn facade_reflection_mask(rel: vec3<f32>, pE: vec3<f32>, nh: vec3<f32>, albedo: vec3<f32>) -> f32 {
  let p0 = enu_to_px(pE);
  let uH = enu_to_px(pE + vec3<f32>(-nh.y, nh.x, 0.0) * 0.5) - p0;
  let uV = enu_to_px(pE + vec3<f32>(0.0, 0.0, 0.5)) - p0;
  let rs = max(1.0, at.c3.z / 720.0);
  let lH = length(uH); let lV = length(uV);
  let h = uH * (clamp(lH * 2.4, 1.5 * rs, 12.0 * rs) / max(lH, 1e-4));
  let v = uV * (clamp(lV * 2.4, 1.5 * rs, 12.0 * rs) / max(lV, 1e-4));
  let base = vec2<f32>(g_px) + 0.5;
  let luma = vec3<f32>(0.2126, 0.7152, 0.0722);
  let lum = dot(albedo, luma);
  var color_sum = albedo;
  var lum_sq_sum = lum * lum;
  var support = 0.0;
  var visible = 0.0;
  for (var i = 0; i < 4; i++) {
    let probe = base + select(v, h, i < 2) * select(1.0, -1.0, i % 2 == 0);
    if (any(probe <= vec2<f32>(0.0)) || any(probe >= at.piece.zw)) { continue; }
    visible += 1.0;
    let px = vec2<i32>(floor(probe));
    let sample_rel = rel_at(px);
    if (sample_rel.w < 0.5) { continue; }
    let gap = abs(dot(to_enu(sample_rel.xyz - rel), nh));
    // and facing the same way (WaterEffect.ts), loosely: tree canopies and roof clutter pass
    // the plane test now and then, but their normals scatter; a wall's vary only along seams
    let nn_p = textureLoad(g_normal, px, 0);
    if (nn_p.w <= 0.5 || all(nn_p.xyz == vec3<f32>(0.0))) { continue; }
    let nP = normalize(to_enu(nn_p.xyz));
    let along = dot(nP.xy, nh.xy) / max(length(nP.xy), 1e-4);
    let w = (1.0 - smoothstep(0.25, 0.75, gap)) * smoothstep(0.55, 0.8, along) * (1.0 - smoothstep(0.4, 0.6, abs(nP.z)));
    let a = textureLoad(g_albedo, px, 0).rgb;
    let l = dot(a, luma);
    support += w;
    color_sum += w * a;
    lum_sq_sum += w * l * l;
  }
  let wall = smoothstep(0.45, 0.95, support / max(visible, 2.0));
  if (wall <= 0.0) { return 0.0; }

  let mean_color = color_sum / (1.0 + support);
  let mean = dot(mean_color, luma);
  let contrast = sqrt(max(lum_sq_sum / (1.0 + support) - mean * mean, 0.0)) / max(mean, 0.02);
  let blue = (mean_color.b - mean_color.r) / max(mean_color.b, 0.02);
  // a green neighbourhood is foliage, whatever its normals do
  if (mean_color.g > mean_color.r * 1.06 && mean_color.g > mean_color.b) { return 0.0; }
  let close_up = smoothstep(2.0, 3.5, min(lH, lV) / rs);
  // close up, shaded stone lit by the blue sky looks much like dark glass: a stricter blue test
  var curtain = 0.48 * smoothstep(mix(0.02, 0.1, close_up), mix(0.18, 0.3, close_up), blue) * (1.0 - smoothstep(0.13, 0.34, mean));
  curtain *= (1.0 - smoothstep(0.06, 0.21, contrast)) * (1.0 - smoothstep(0.025, 0.09, lum - mean));
  let pane = facade_window_rect(uH, uV, rs, true);
  // the curtain stays even across the wall unless its own frames are measured here
  let frames = close_up * smoothstep(0.0, 0.65, pane.y) * (1.0 - pane.x);
  return wall * max(curtain * mix(1.0, 0.35, frames), 0.9 * pane.x * smoothstep(0.0, 0.65, pane.y));
}

// dark ground at the height of the mapped water (as WaterEffect.ts atLevel)
fn at_water_level(px: vec2<i32>) -> f32 {
  let q = clamp(px, vec2<i32>(0), vec2<i32>(at.piece.zw) - 1);
  let r = rel_at(q);
  if (r.w < 0.5) { return 0.0; }
  let p = to_enu(r.xyz - at.enu_rel.xyz);
  let lum = dot(textureLoad(g_albedo, q, 0).rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  return (1.0 - smoothstep(at.glow.w, at.glow.w + 0.8, abs(p.z + dot(p.xy, p.xy) / 12742000.0 - at.fill.w))) * (1.0 - smoothstep(0.24, 0.32, lum));
}

// w: the map's water, 0.5 where a bridge crosses it: what lies at the water's height is water (as WaterEffect.ts underDeck)
fn under_deck(w: f32, p: vec3<f32>) -> f32 {
  var here = 0.0;
  if (at.glow.w > 0.0) { here = 1.0 - smoothstep(at.glow.w, at.glow.w + 0.8, abs(p.z + dot(p.xy, p.xy) / 12742000.0 - at.fill.w)); }
  return mix(max(0.0, 2.0 * w - 1.0), min(1.0, 2.0 * w), here);
}

fn water_at(px: vec2<i32>, up: vec3<f32>) -> f32 {
  let nn = textureLoad(g_normal, px, 0);
  if (nn.w <= 0.5 || all(nn.xyz == vec3<f32>(0.0))) { return 0.0; }
  let a = textureLoad(g_albedo, px, 0).rgb;
  let n = normalize(nn.xyz);
  let lum = dot(a, vec3<f32>(0.2126, 0.7152, 0.0722));
  let blue = smoothstep(0.12, 0.35, (a.b - a.r) / max(a.b, 0.01));
  let notLeaf = step(a.g, a.b * 1.3 + 0.01);
  let dark = 1.0 - smoothstep(0.24, 0.4, lum);
  let flat_ = smoothstep(0.985, 0.998, dot(n, up));
  var mappedV = 0.0;
  if (at.enu_rel.w > 0.5) {
    let r = rel_at(px);
    if (r.w > 0.5) {
      let pE = to_enu(r.xyz - at.enu_rel.xyz);
      let m = pE.xy / (2.0 * at.c2.w) + 0.5;
      if (m.x > 0.0 && m.y > 0.0 && m.x < 1.0 && m.y < 1.0) { mappedV = under_deck(textureSampleLevel(water_map, lut_smp, m, 0.0).r, pE); }
      // past the map: at the height of the mapped water, and wide: still so 40 and 80 m to one side
      // (as WaterEffect.ts mappedAt)
      else if (at.glow.w > 0.0 && at.glow.w <= 3.3) {
        mappedV = at_water_level(px);
        if (mappedV > 0.0) {
          // 40 m across the view here, in pixels
          let right = normalize(cross(normalize(r.xyz - at.cam_rel.xyz), up)) * 40.0;
          let a = at.vp * vec4<f32>(r.xyz, 1.0); let b = at.vp * vec4<f32>(r.xyz + right, 1.0);
          let s = vec2<i32>(i32(round((b.x / b.w - a.x / a.w) * 0.5 * at.piece.z)), 0);
          mappedV *= max(min(at_water_level(px - s), at_water_level(px - 2 * s)), min(at_water_level(px + s), at_water_level(px + 2 * s)));
        }
      }
    }
  }
  let mapped = smoothstep(0.4, 0.9, mappedV) * (1.0 - smoothstep(0.38, 0.55, lum));
  return max(blue * dark, mapped) * notLeaf * flat_;
}
fn water_mask(px: vec2<i32>) -> f32 {
  let camera = at.origin.xyz + at.cam_rel.xyz;
  let up = normalize(camera / (at.radii.xyz * at.radii.xyz));
  let c = water_at(px, up);
  if (c <= 0.0) { return 0.0; }
  let m = c * 0.4 + (water_at(px + vec2<i32>(1, 0), up) + water_at(px - vec2<i32>(1, 0), up) + water_at(px + vec2<i32>(0, 1), up) + water_at(px - vec2<i32>(0, 1), up)) * 0.15;
  return c * smoothstep(0.55, 0.85, m);
}

struct LightOut {
  @location(0) color: vec4<f32>,
  // view-axis distance (m) for the lens blur; 1e9 = sky
  @location(1) vz: vec4<f32>,
  // glass on facades, added up over the sub-frames: rg its facing (ENU), b how far it is known (the model's), a how much; weighted by a
  @location(2) glass: vec4<f32>,
}

@fragment fn fs_light(@builtin(position) p: vec4<f32>) -> LightOut {
  let tp = p.xy - at.piece.xy;
  let px = vec2<i32>(floor(tp));
  let ndc = vec2<f32>(tp.x / at.piece.z * 2.0 - 1.0, 1.0 - tp.y / at.piece.w * 2.0);
  let nearh = at.inv_vp * vec4<f32>(ndc, 1.0, 1.0);
  let near_rel = nearh.xyz / nearh.w;
  let ray_rel = near_rel - at.cam_rel.xyz;
  let ray = normalize(ray_rel);
  // takram's ray: un-normalised, interpolated; fragmentAngle from its screen derivatives
  let fragment_angle = length(dpdx(ray) + dpdy(ray)) / length(ray);
  let cam_ecef = at.origin.xyz + at.cam_rel.xyz;
  let camera = (cam_ecef + at.alt_corr.xyz) * METER_TO_LENGTH_UNIT;
  let sun = at.sun.xyz;
  let depth = textureLoad(g_depth, px, 0);
  // ---- clouds (takram CloudsEffect): the overlay and light shafts the AP effect composites ----
  let clouds_on = cu.misc0.w > 0.5 && at.misc.w <= 0.5;
  let cam_c = cam_ecef + cu.alt_corr.xyz;
  var scene_dist = 0.0;
  if (depth > 0.0) {
    let sh = at.inv_vp * vec4<f32>(ndc, depth, 1.0);
    scene_dist = length(sh.xyz / sh.w - at.cam_rel.xyz);
  }
  let pre = c_pre(cam_c, ray, scene_dist);
  // derivatives in uniform control flow (the app's getMipLevel at the ray origin, and the
  // implicit level of its turbulence texture() reads)
  let guv = c_cube_sphere_uv(pre.origin) * cu.lw.xy;
  let res = vec2<f32>(cu.origin.w, cu.sun.x);
  let wc = guv * res;
  let wdx = dpdx(wc); let wdy = dpdy(wc);
  let cloud_mip = max(0.0, 0.5 * log2(max(1.0, max(dot(wdx, wdx), dot(wdy, wdy)) * 0.1)));
  let tc = guv * cu.turb.xy * 128.0;
  let tdx = dpdx(tc); let tdy = dpdy(tc);
  let turb_lod = max(0.0, 0.5 * log2(max(dot(tdx, tdx), dot(tdy, tdy))));
  let frag = vec2<f32>(p.x, cu.sun.x - p.y);
  var cl = CloudOut(vec4<f32>(0.0), 0.0);
  if (clouds_on) { cl = clouds_pixel(cam_c, ray, pre, cloud_mip, turb_lod, frag); }
  let shadow_length = cl.shadow_length;
  var radiance: vec3<f32>;
  // glass on facades for the water pass (as WaterEffect.ts glassFacade): weight, facade azimuth (ENU)
  var glass_w = 0.0;
  var glass_n = vec2<f32>(1.0, 0.0);
  var glass_known = 0.0;
  if (clouds_on && cl.color.a == 1.0) {
    radiance = cl.color.rgb;
    if (depth <= 0.0) { radiance += city_light(vec3<f32>(0.0), ray, vec3<f32>(0.0), vec3<f32>(0.0), true) + flash_sky(ray); }
  } else if (depth <= 0.0) {
    radiance = getSkyRadiance(camera, ray, shadow_length, sun, fragment_angle);
    radiance = radiance * (1.0 - cl.color.a) + cl.color.rgb;
    if (at.misc.w <= 0.5) { radiance += city_light(vec3<f32>(0.0), ray, vec3<f32>(0.0), vec3<f32>(0.0), true) + flash_sky(ray); }
  } else {
    let wh = at.inv_vp * vec4<f32>(ndc, depth, 1.0);
    let rel = wh.xyz / wh.w;
    let geom_corr = at.alt_corr.xyz * METER_TO_LENGTH_UNIT * (1.0 - at.alt_corr.w);
    var pos = (at.origin.xyz + rel) * METER_TO_LENGTH_UNIT + geom_corr;
    g_px = vec2<i32>(px);
    var albedo = textureLoad(g_albedo, px, 0).rgb;
    // the photo colour before the snow (the app's lightning reads it from its water-mask pass)
    let photo = albedo;
    let nn = textureLoad(g_normal, px, 0);
    // finished radiance from the app's forward-lit traffic (its lighting mask: no lighting, no snow)
    let prelit = nn.w > 1.5;
    if (at.c3.w > 0.0 && nn.w > 0.5 && !prelit && at.misc.w <= 0.5) {
      let nE = normalize(to_enu(nn.xyz));
      let vert = 1.0 - smoothstep(0.15, 0.3, abs(nE.z));
      let nh = normalize(vec3<f32>(nE.xy, 0.0) + vec3<f32>(1e-6, 0.0, 0.0));
      let dirE = normalize(to_enu(ray));
      let cosV = dot(nh, -dirE);
      let leafy = photo.g > photo.r * 1.12 && photo.g > photo.b;
      let model = at.glass.x > 0.5;
      var gm = vec4<f32>(0.0);
      if (model) {
        gm = textureLoad(glass_marks, px, 0);
        glass_known = smoothstep(0.02, 0.3, gm.g) * (1.0 - smoothstep(at.glass.z * 0.86, at.glass.z, length(rel - at.cam_rel.xyz)));
      }
      if (vert > 0.01 && cosV > 0.02 && (!leafy || glass_known >= 0.5)) {
        let pE = to_enu(rel - at.enu_rel.xyz);
        let built = built_up_at(pE);
        glass_n = nh.xy;
        if (built > 0.01 && model) {
          // too far off (or not looked at) to tell the windows: the whole wall gets the share of a mirror its
          // windows would add up to, more where the photo is dark (WaterEffect.ts GLASS_MAP)
          var even = 0.0;
          if (glass_known < 0.99) {
            var l = 0.0;
            for (var i = 0; i < 9; i++) {
              let q = clamp(px + vec2<i32>(vec2<f32>(f32(i % 3) - 1.0, f32(i / 3) - 1.0) * 2.5), vec2<i32>(0), vec2<i32>(at.piece.zw) - 1);
              l += dot(textureLoad(g_albedo, q, 0).rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
            }
            even = min(1.0, at.glass.y * mix(0.42, 0.1, smoothstep(0.03, 0.3, l / 9.0)));
          }
          glass_w = mix(even, smoothstep(0.05, 0.95, gm.r / max(gm.g, 1e-4)), glass_known) * built * vert;
          // the pane's own flat facing, not the bumpy photo mesh's
          if (glass_known > 0.0 && dot(gm.ba, gm.ba) > 1e-8) {
            let f = normalize(gm.ba);
            if (dot(f, nh.xy) > 0.6) { glass_n = normalize(mix(nh.xy, f, glass_known)); }
          }
        } else if (built > 0.01) { glass_w = facade_reflection_mask(rel, pE, nh, photo) * built * vert; }
      }
    }
    // fallen snow on the tiles' colours, before lighting (the app's SnowEffect runs before
    // its unlit copy and the AP, so the city lights see the snow too)
    if (at.snow.x > 0.0 && at.misc.w <= 0.5 && nn.w > 0.5 && !prelit && any(nn.xyz != vec3<f32>(0.0))) {
      albedo = snow_albedo(albedo, rel, nn.xyz, water_mask(px));
    }
    var normal = nn.xyz;
    // correctGeometricError
    let radii = at.radii.xyz * METER_TO_LENGTH_UNIT;
    let sphere_normal = normalize(pos / (radii * radii));
    let sphere_pos = BOTTOM_RADIUS * sphere_normal;
    normal = mix(normal, sphere_normal, at.alt_corr.w);
    pos = mix(pos, sphere_pos, at.alt_corr.w);
    if (at.misc.w > 0.5 || prelit) {
      radiance = albedo;
    } else if (nn.w > 0.5) {
      // getSunSkyIrradiance: Lambert, albedoScale / PI
      let diffuse = albedo * at.radii.w * (1.0 / PI);
      let r = length(pos);
      let mu_s = dot(pos, sun) / r;
      let sky_irr = GetIrradiance(r, mu_s) * (1.0 + dot(normal, pos) / r) * 0.5 * SKY_L;
      var sun_irr = SOLAR_IRRADIANCE * GetTransmittanceToSun(r, mu_s) * max(dot(normal, sun), 0.0) * SUN_L;
      // the light the sunlit ground throws back (the app's atmospherePatch.ts DCL_BOUNCE)
      let up = pos / r;
      let ground_e = SOLAR_IRRADIANCE * GetTransmittanceToSun(r, mu_s) * max(mu_s, 0.0) * SUN_L * at.snow.w + GetIrradiance(r, mu_s) * SKY_L;
      let bounce = ground_e * mix(vec3<f32>(0.2, 0.185, 0.165), vec3<f32>(0.75), clamp(at.snow.x, 0.0, 1.0)) * (at.snow.z * 0.5 * (1.0 - dot(normalize(normal), up)));
      // cast shadows: the receiver in view space before the geometric-error correction, the G-buffer normal
      if (at.sh.w > 0.0) { sun_irr *= dcl_sun_visibility(rel, nn.xyz, dot(normalize(normal), sun)); }
      // ground cloud shadows (the AP effect's HAS_SHADOW, PCF radius from the pixel size of a shadow texel)
      if (clouds_on && cu.misc0.w < 1.5) {
        let px_m = max(scene_dist, 1.0) * cu.sh_int1.w;
        let size = cu.sh_int1.z / px_m;
        let radius = clamp(0.0 + (size - 10.0) / 40.0 * cu.shf.w, 0.0, cu.shf.w);
        sun_irr *= clouds_ground_transmittance(pos, rel, c_stbn(frag, i32(at.cloud.x)), frag, radius);
      }
      radiance = diffuse * (sun_irr + sky_irr + bounce);
    } else {
      radiance = albedo;
    }
    if (at.misc.w <= 0.5) {
      let ap = GetSkyLuminanceToPoint(camera, pos, shadow_length, sun);
      radiance = radiance * ap.t + ap.l;
      radiance = radiance * (1.0 - cl.color.a) + cl.color.rgb;
      // city lights light the photo colour (as the app's CityLights.ts intends: its code
      // reads the already-lit image, which at night rounds to zero in its half-float
      // buffer and turns every wall into 'trees' with no windows), at the surface
      // point before the geometric-error correction moved `pos`
      radiance += city_light(rel, ray, albedo, select(vec3<f32>(0.0), nn.xyz, nn.w > 0.5), false);
      radiance += flash_surface(photo, select(vec3<f32>(0.0), nn.xyz, nn.w > 0.5));
    }
  }
  // the app's PreExposure pass: radiance x gain, finite, at most 30000
  var c = radiance * at.cam_rel.w;
  if (any(c != c) || any(abs(c) > vec3<f32>(3.0e38))) { c = vec3<f32>(0.0); }
  c = min(c, vec3<f32>(30000.0));
  var o: LightOut;
  o.color = vec4<f32>(c * at.misc.z, at.misc.z);
  // reversed-Z infinite projection with near 0.5: depth = 0.5 / view z
  // g: the water mask (the app's WaterMaskPass r) for the water pass
  var wm = 0.0;
  if (depth > 0.0 && at.misc.w <= 0.5) { wm = water_mask(px); }
  o.vz = vec4<f32>(select(1e9, 0.5 / depth, depth > 0.0), wm, 0.0, 0.0);
  o.glass = vec4<f32>(glass_n, glass_known, 1.0) * glass_w * at.misc.z;
  return o;
}


// ---- stars: one point per catalogue star, `pointSize` pixels square, over the sky only ----
struct StarOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) dir: vec3<f32>,
  @location(1) color: vec3<f32>,
}
// dir: unit direction in the catalogue frame; color: colour x the magnitude falloff (no intensity)
@vertex fn vs_star(@builtin(vertex_index) vi: u32, @location(0) dir_in: vec4<f32>, @location(1) col: vec4<f32>) -> StarOut {
  let d = vec3<f32>(dot(at.star0.xyz, dir_in.xyz), dot(at.star1.xyz, dir_in.xyz), dot(at.star2.xyz, dir_in.xyz));
  // at infinity: the camera's translation drops out
  let c = at.vp * vec4<f32>(d, 0.0);
  var o: StarOut;
  o.dir = d;
  o.color = col.rgb;
  if (c.w <= 0.0 || at.star_k.x <= 0.0) { o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); return o; }
  // centre in piece-target pixels, then in the inner viewport's NDC
  let ndc = c.xy / c.w;
  let tp = vec2<f32>((ndc.x + 1.0) * 0.5 * at.piece.z, (1.0 - ndc.y) * 0.5 * at.piece.w);
  let fp = tp + at.piece.xy;
  let corner = vec2<f32>(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
  let px = fp + corner * (at.star_k.y * 0.5);
  let v = (px - at.inner.xy) / at.inner.zw;
  o.pos = vec4<f32>(v.x * 2.0 - 1.0, 1.0 - v.y * 2.0, 0.0, 1.0);
  return o;
}
@fragment fn fs_star(in: StarOut) -> @location(0) vec4<f32> {
  let tp = in.pos.xy - at.piece.xy;
  if (textureLoad(g_depth, vec2<i32>(floor(tp)), 0) > 0.0) { discard; }
  let ray = normalize(in.dir);
  let camera = (at.origin.xyz + at.cam_rel.xyz + at.alt_corr.xyz) * METER_TO_LENGTH_UNIT;
  let r = length(camera);
  if (RayIntersectsGround(r, dot(camera, ray) / r)) { discard; }
  let t = GetSkyLuminance(camera, ray, 0.0, at.sun.xyz).t;
  var c = t * in.color * at.star_k.x * at.cam_rel.w;
  c = min(c, vec3<f32>(30000.0));
  return vec4<f32>(c * at.misc.z, 0.0);
}
