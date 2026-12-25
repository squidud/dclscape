// Traffic from the app (nativeTraffic.ts), drawn into the G-buffer after the tiles.
//  - albedo (birds, aircraft): the app's MeshBasicMaterial with vertex colours: albedo into
//    the G-buffer, lit by the light pass like the terrain
//  - lit (vehicles): the app's MeshPhysicalMaterial / MeshStandardMaterial (three r187,
//    lights_physical_pars_fragment): sun light, sky light probe (SH) and the PMREM reflection
//    map, written as finished radiance with normal.w = 2, so the light pass only adds the
//    aerial perspective (the app's lighting mask)
//  - lamp: the vehicles' lamp lenses (GroundTraffic.tsx lampMaterial), finished radiance
//  - decal: the contact / sun shadows under vehicles, darkening the albedo before lighting
//  - beam: what the lamps throw on the road, added after the light pass (HeadlightPass.ts)

struct TU {
  vp: mat4x4<f32>,
  view: mat4x4<f32>,     // world -> view rotation
  cam: vec4<f32>,        // camera, relative to the origin
  sun_dir: vec4<f32>,    // world, toward the sun
  sun_col: vec4<f32>,    // the sun light's colour x intensity
  sh: array<vec4<f32>, 9>,
  misc: vec4<f32>,       // x ENVMAP_MAX_LOD, y has env
}
@group(0) @binding(0) var<uniform> u: TU;
struct Mat {
  color: vec4<f32>,      // rgb, roughness
  params: vec4<f32>,     // metalness, clearcoat, clearcoatRoughness, ior
  spec: vec4<f32>,       // specularColor, specularIntensity
  emissive: vec4<f32>,   // rgb x intensity, envMapIntensity
  flags: vec4<f32>,      // vertexColors, instanceColor, sunVis, physical
}
@group(1) @binding(0) var<uniform> m: Mat;
@group(0) @binding(1) var env: texture_cube<f32>;
@group(0) @binding(2) var dfg_lut: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var decal_alpha: texture_2d<f32>;

const PI: f32 = 3.141592653589793;
const RECIPROCAL_PI: f32 = 0.3183098861837907;
const EPSILON: f32 = 1e-6;

struct VIn {
  @location(0) p: vec3<f32>, @location(1) n: vec3<f32>, @location(2) c: vec3<f32>,
  @location(3) r0: vec4<f32>, @location(4) r1: vec4<f32>, @location(5) r2: vec4<f32>, @location(6) ic: vec4<f32>,
  @location(7) x: vec4<f32>,   // vehicles: the share of the sky's light in x; beams: where the lamps are
}
struct VO {
  @builtin(position) pos: vec4<f32>,
  @location(0) w: vec3<f32>,   // world, relative to the origin
  @location(1) n: vec3<f32>,   // world normal
  @location(2) c: vec3<f32>,
  @location(3) ic: vec4<f32>,
  @location(4) fwd: vec3<f32>, // the model's -z in the world (lamps)
  @location(5) uv: vec2<f32>,  // PlaneGeometry's uv from its position (decals)
  @location(6) sky: f32,       // the share of the sky's light that gets down to a vehicle
}
@vertex fn vs(i: VIn) -> VO {
  var o: VO;
  let w = vec3<f32>(dot(i.r0.xyz, i.p) + i.r0.w, dot(i.r1.xyz, i.p) + i.r1.w, dot(i.r2.xyz, i.p) + i.r2.w);
  // normal matrix: inverse transpose of the 3x3 part (cofactors / determinant)
  let a = mat3x3<f32>(vec3<f32>(i.r0.x, i.r1.x, i.r2.x), vec3<f32>(i.r0.y, i.r1.y, i.r2.y), vec3<f32>(i.r0.z, i.r1.z, i.r2.z));
  let cof = mat3x3<f32>(cross(a[1], a[2]), cross(a[2], a[0]), cross(a[0], a[1]));
  o.pos = u.vp * vec4<f32>(w, 1.0);
  o.w = w;
  o.n = cof * i.n * sign(determinant(a));
  o.uv = i.p.xy + 0.5;
  o.c = i.c;
  o.ic = i.ic;
  o.fwd = -a[2];
  o.sky = i.x.x;
  return o;
}

struct FO { @location(0) c: vec4<f32>, @location(1) n: vec4<f32>, @location(2) id: u32 }

// --- albedo (MeshBasicMaterial, vertex colours x instance colour; DoubleSide) ---------------
@fragment fn fs_albedo(i: VO, @builtin(front_facing) ff: bool) -> FO {
  var o: FO;
  o.c = vec4<f32>(i.c * i.ic.rgb, 1.0);
  var n = normalize(i.n);
  if (!ff) { n = -n; }
  o.n = vec4<f32>(n, 1.0);
  o.id = 0u;
  return o;
}

// --- lamps ---------------------------------------------------------------------------------
@fragment fn fs_lamp(i: VO) -> FO {
  var o: FO;
  let front = step(0.5, i.c.r);
  let white = step(0.5, i.c.g);
  let I = mix(i.ic.g, i.ic.r, front);
  let head_end = mix(1.0 - i.ic.b, i.ic.b, front);
  let on = mix(1.0 - head_end, head_end, white);
  let out_dir = normalize(i.fwd) * select(-1.0, 1.0, front > 0.5);
  let cos_a = dot(out_dir, normalize(u.cam.xyz - i.w));
  let lobe = select(smoothstep(-0.2, 0.2, cos_a), 0.032 * smoothstep(0.0, 0.25, cos_a) + 0.968 * pow(max(cos_a, 0.0), 13.0), white > 0.5);
  o.c = vec4<f32>(mix(vec3<f32>(4.1, 0.16, 0.04), vec3<f32>(1.0, 0.93, 0.84), white) * I * on * lobe, 1.0);
  o.n = vec4<f32>(normalize(i.n), 2.0);
  o.id = 0u;
  return o;
}

// --- decals ----------------------------------------------------------------------------------
// the app's 64x64 alpha texture with its mips (traffic.rs decal_texture)
struct DO { @location(0) c: vec4<f32>, @builtin(frag_depth) depth: f32 }
@fragment fn fs_decal(i: VO) -> DO {
  var o: DO;
  // scaled by the instance colour's r: 0.6 x fade for the contact shadow, 0.78 x sun strength
  // x sunVis x fade for the sun shadow (GroundTraffic.tsx castShadows)
  let a = textureSample(decal_alpha, smp, i.uv).r * i.ic.r;
  // blended as dst * (1 - a): the black decal over the albedo
  o.c = vec4<f32>(0.0, 0.0, 0.0, a);
  // the app's polygonOffset(-2, -8) on its float depth buffer (standard z, near 1): toward the
  // camera by 2 x the depth slope per pixel + 8 x 2^-24 x z^2 (d = 1 - 1/z has exponent -1),
  // here in metres along the view axis (reversed infinite z, near 0.5: d = 0.5 / z)
  let z = 0.5 / i.pos.z;
  let slope = max(abs(dpdx(z)), abs(dpdy(z)));
  let zo = max(z - (2.0 * slope + 8.0 * exp2(-24.0) * z * z), 1e-3);
  o.depth = 0.5 / zo;
  return o;
}

// --- vehicles (three r187 physical lighting) --------------------------------------------------
fn pow2(x: f32) -> f32 { return x * x; }
fn F_Schlick3(f0: vec3<f32>, f90: f32, dot_vh: f32) -> vec3<f32> {
  let fresnel = exp2((-5.55473 * dot_vh - 6.98316) * dot_vh);
  return f0 * (1.0 - fresnel) + f90 * fresnel;
}
fn V_GGX_SmithCorrelated(alpha: f32, dot_nl: f32, dot_nv: f32) -> f32 {
  let a2 = pow2(alpha);
  let gv = dot_nl * sqrt(a2 + (1.0 - a2) * pow2(dot_nv));
  let gl = dot_nv * sqrt(a2 + (1.0 - a2) * pow2(dot_nl));
  return 0.5 / max(gv + gl, EPSILON);
}
fn D_GGX(alpha: f32, dot_nh: f32) -> f32 {
  let a2 = pow2(alpha);
  let denom = pow2(dot_nh) * (a2 - 1.0) + 1.0;
  return RECIPROCAL_PI * a2 / pow2(denom);
}
fn brdf_ggx(l: vec3<f32>, v: vec3<f32>, n: vec3<f32>, f0: vec3<f32>, f90: f32, rough: f32) -> vec3<f32> {
  let alpha = pow2(max(rough, 0.045));
  let h = normalize(l + v);
  let dot_nl = clamp(dot(n, l), 0.0, 1.0);
  let dot_nv = clamp(dot(n, v), 0.0, 1.0);
  let dot_nh = clamp(dot(n, h), 0.0, 1.0);
  let dot_vh = clamp(dot(v, h), 0.0, 1.0);
  return F_Schlick3(f0, f90, dot_vh) * (V_GGX_SmithCorrelated(alpha, dot_nl, dot_nv) * D_GGX(alpha, dot_nh));
}
fn dfg(rough: f32, dot_nv: f32) -> vec2<f32> {
  return textureSampleLevel(dfg_lut, smp, vec2<f32>(rough, dot_nv), 0.0).rg;
}
fn multiscatter(fab: vec2<f32>, fr: vec3<f32>, f90: f32, ss: ptr<function, vec3<f32>>, ms: ptr<function, vec3<f32>>) {
  let fss_ess = fr * fab.x + f90 * fab.y;
  let ess = fab.x + fab.y;
  let ems = 1.0 - ess;
  let favg = fr + (1.0 - fr) * 0.047619;
  let fms = fss_ess * favg / (1.0 - ems * favg);
  *ss += fss_ess;
  *ms += fms * ems;
}
fn sh_irradiance(n: vec3<f32>) -> vec3<f32> {
  let x = n.x; let y = n.y; let z = n.z;
  var r = u.sh[0].rgb * 0.886227;
  r += u.sh[1].rgb * 2.0 * 0.511664 * y;
  r += u.sh[2].rgb * 2.0 * 0.511664 * z;
  r += u.sh[3].rgb * 2.0 * 0.511664 * x;
  r += u.sh[4].rgb * 2.0 * 0.429043 * x * y;
  r += u.sh[5].rgb * 2.0 * 0.429043 * y * z;
  r += u.sh[6].rgb * (0.743125 * z * z - 0.247708);
  r += u.sh[7].rgb * 2.0 * 0.429043 * x * z;
  r += u.sh[8].rgb * 0.429043 * (x * x - y * y);
  return r;
}
fn env_at(d: vec3<f32>, lod: f32) -> vec3<f32> {
  if (u.misc.y < 0.5) { return vec3<f32>(0.0); }
  return textureSampleLevel(env, smp, d, lod).rgb;
}
fn roughness_to_mip(r0: f32) -> f32 {
  let r = clamp(r0, 0.0, 1.0);
  return u.misc.x * r * (2.0 - r);
}
fn ibl_radiance(v: vec3<f32>, n: vec3<f32>, rough: f32) -> vec3<f32> {
  var rv = reflect(-v, n);
  rv = normalize(mix(rv, n, pow2(pow2(rough))));
  return env_at(rv, roughness_to_mip(rough)) * m.emissive.w;
}

@fragment fn fs_lit(i: VO) -> FO {
  var o: FO;
  // view space, as three works (the normal matrix and the view direction)
  let vrot = mat3x3<f32>(u.view[0].xyz, u.view[1].xyz, u.view[2].xyz);
  let wn = normalize(i.n);
  let n = normalize(vrot * wn);
  let vpos = vrot * (i.w - u.cam.xyz);
  let v = normalize(-vpos);
  var tint = vec3<f32>(1.0);
  if (m.flags.y > 0.5) { tint = select(vec3<f32>(1.0), i.c, m.flags.x > 0.5) * i.ic.rgb; }
  let diffuse = m.color.rgb * tint;
  let metal = m.params.x;
  let dxy = max(abs(dpdx(n)), abs(dpdy(n)));
  let geom_rough = max(max(dxy.x, dxy.y), dxy.z);
  let rough = min(max(m.color.w, 0.045) + geom_rough, 1.0);
  let diffuse_contrib = diffuse * (1.0 - metal);
  var spec_color = vec3<f32>(0.04);
  var f90 = 1.0;
  if (m.flags.w > 0.5) {
    f90 = mix(m.spec.w, 1.0, metal);
    spec_color = min(vec3<f32>(pow2((m.params.w - 1.0) / (m.params.w + 1.0))) * m.spec.rgb, vec3<f32>(1.0)) * m.spec.w;
  }
  let spec_blended = mix(spec_color, diffuse, metal);
  let cc = clamp(m.params.y, 0.0, 1.0);
  let cc_rough = min(max(m.params.z, 0.045) + geom_rough, 1.0);
  let dot_nv = clamp(dot(n, v), 0.0, 1.0);
  let fab = dfg(rough, dot_nv);
  let msc = 1.0 + spec_blended * (1.0 / (fab.x + fab.y) - 1.0);

  var direct_diffuse = vec3<f32>(0.0);
  var direct_spec = vec3<f32>(0.0);
  var cc_direct = vec3<f32>(0.0);
  // sun (directional light), less in a building's shadow
  var sun_col = u.sun_col.rgb;
  if (m.flags.z > 0.5) { sun_col *= i.ic.w; }
  let l = normalize(vrot * u.sun_dir.xyz);
  let dot_nl = clamp(dot(n, l), 0.0, 1.0);
  let irr = dot_nl * sun_col;
  if (cc > 0.0) {
    cc_direct += irr * brdf_ggx(l, v, n, vec3<f32>(0.04), 1.0, cc_rough);
  }
  direct_spec += irr * brdf_ggx(l, v, n, spec_blended, f90, rough) * msc;
  let dot_vh = clamp(dot(v, normalize(l + v)), 0.0, 1.0);
  let F = F_Schlick3(spec_color, f90, dot_vh);
  direct_diffuse += irr * diffuse_contrib * RECIPROCAL_PI * (vec3<f32>(1.0) - F);

  // indirect: the sky light probe and the reflection map (world directions)
  let irradiance = sh_irradiance(wn) * i.sky;
  let wv = normalize(u.cam.xyz - i.w);
  let radiance = ibl_radiance(wv, wn, rough) * i.sky;
  let cc_radiance = ibl_radiance(wv, wn, cc_rough) * i.sky;
  // RE_IndirectDiffuse_Physical
  var ss = vec3<f32>(0.0); var ms = vec3<f32>(0.0);
  multiscatter(fab, spec_color, f90, &ss, &ms);
  let indirect_diffuse = irradiance * diffuse_contrib * RECIPROCAL_PI * (vec3<f32>(1.0) - ss - ms);
  // RE_IndirectSpecular_Physical
  var cc_indirect = vec3<f32>(0.0);
  if (cc > 0.0) {
    let e = dfg(cc_rough, dot_nv);
    cc_indirect += cc_radiance * (vec3<f32>(0.04) * e.x + 1.0 * e.y);
  }
  var ss_d = vec3<f32>(0.0); var ms_d = vec3<f32>(0.0); var ss_m = vec3<f32>(0.0); var ms_m = vec3<f32>(0.0);
  multiscatter(fab, spec_color, f90, &ss_d, &ms_d);
  multiscatter(fab, diffuse, f90, &ss_m, &ms_m);
  let ss2 = mix(ss_d, ss_m, metal);
  // (the map's own diffuse light is left out: it is the probe's once more, GroundTraffic.tsx patch)
  let indirect_spec = radiance * ss2;

  var outgoing = direct_diffuse + indirect_diffuse + direct_spec + indirect_spec + m.emissive.rgb;
  if (cc > 0.0) {
    let fcc = F_Schlick3(vec3<f32>(0.04), 1.0, dot_nv);
    outgoing = outgoing * (vec3<f32>(1.0) - cc * fcc) + (cc_direct + cc_indirect) * cc;
  }
  o.c = vec4<f32>(outgoing, 1.0);
  o.n = vec4<f32>(wn, 2.0);
  o.id = 0u;
  return o;
}

// --- what the lamps throw on the road ---------------------------------------------------------
// Same as src/render/HeadlightPass.ts: a box round the space each vehicle's lamps reach; every pixel in it finds
// the surface there from the depth and adds albedo * E / pi.
struct BeamU {
  piece: vec4<f32>, // the piece in the frame: left, top (with the margin); its G-buffer's size
  scale: vec4<f32>, // G-buffer size / piece size (x, y), extinction (1/m), light per cd/m2
}
@group(1) @binding(0) var<uniform> b: BeamU;
@group(1) @binding(1) var b_albedo: texture_2d<f32>;
@group(1) @binding(2) var b_normal: texture_2d<f32>;
@group(1) @binding(3) var b_depth: texture_depth_2d;
struct BO {
  @builtin(position) pos: vec4<f32>,
  @location(0) p: vec3<f32>,                          // in the vehicle's frame: x right, y up, -z ahead
  @location(1) z: f32,                                // along the view axis
  @location(2) @interpolate(flat) cam: vec3<f32>,     // the camera in the vehicle's frame
  @location(3) @interpolate(flat) lamp: vec4<f32>,    // half the lamps' distance, their height, half the length, reach
  @location(4) @interpolate(flat) light: vec4<f32>,   // headlamps (1 = low beam), tail lamps (cd)
  @location(5) @interpolate(flat) ax: vec3<f32>,      // the vehicle's axes in the world
  @location(6) @interpolate(flat) ay: vec3<f32>,
  @location(7) @interpolate(flat) az: vec3<f32>,
}
@vertex fn vs_beam(i: VIn) -> BO {
  var o: BO;
  let p = vec3<f32>(i.p.x * 24.0, i.p.y * 8.0, mix(-i.x.z - i.x.w, i.x.z + 7.0 * step(0.01, i.ic.y), i.p.z + 0.5));
  let t = vec3<f32>(i.r0.w, i.r1.w, i.r2.w);
  o.ax = vec3<f32>(i.r0.x, i.r1.x, i.r2.x);
  o.ay = vec3<f32>(i.r0.y, i.r1.y, i.r2.y);
  o.az = vec3<f32>(i.r0.z, i.r1.z, i.r2.z);
  let w = t + o.ax * p.x + o.ay * p.y + o.az * p.z;
  let c = u.cam.xyz - t;
  o.cam = vec3<f32>(dot(o.ax, c), dot(o.ay, c), dot(o.az, c));
  o.p = p;
  o.z = -(u.view * vec4<f32>(w - u.cam.xyz, 0.0)).z;
  o.lamp = i.x;
  o.light = i.ic;
  // the camera covers the piece with its margin, the viewport the piece alone
  let q = u.vp * vec4<f32>(w, 1.0);
  o.pos = vec4<f32>(q.xy * b.scale.xy, q.zw);
  return o;
}
fn low_beam(h: f32, v: f32) -> f32 {
  let below = 1.0 / (1.0 + exp((v + 0.01) / 0.004));
  let k = max(-v - 0.01, 0.0);
  return (18000.0 * exp(-h * h / 0.045 - k / 0.06) + 2500.0 * exp(-h * h / 0.3 - k / 0.22)) * below + 120.0 * exp(-h * h / 0.5 - abs(v) / 0.3);
}
@fragment fn fs_beam(i: BO) -> @location(0) vec4<f32> {
  let px = vec2<i32>(floor(i.pos.xy - b.piece.xy));
  let d = textureLoad(b_depth, px, 0);
  let nn = textureLoad(b_normal, px, 0);
  if (d <= 0.0 || nn.w > 1.5) { discard; } // the sky, or a vehicle: finished light, not a colour
  let albedo = textureLoad(b_albedo, px, 0).rgb;
  let p = i.cam + (i.p - i.cam) * (0.5 / d / i.z); // reversed infinite z, near 0.5
  let ahead = -p.z - i.lamp.z;
  let behind = p.z - i.lamp.z;
  if (abs(p.x) > 12.0 || abs(p.y) > 4.0 || (ahead < 0.02 && behind < 0.02) || ahead > i.lamp.w || behind > 7.0) { discard; }
  var n = vec3<f32>(0.0, 1.0, 0.0);
  if (nn.w > 0.5) { n = normalize(vec3<f32>(dot(i.ax, nn.xyz), dot(i.ay, nn.xyz), dot(i.az, nn.xyz))); }
  let ground = smoothstep(0.7, 0.9, n.y);
  let slack = 0.5 + 0.04 * max(ahead, 0.0);
  let y = mix(p.y, sign(p.y) * max(abs(p.y) - slack, 0.0), ground);
  var E = vec3<f32>(0.0);
  for (var k = 0; k < 2; k++) {
    let x = p.x - select(i.lamp.x, -i.lamp.x, k == 0);
    if (ahead > 0.02 && i.light.x > 0.0) {
      let to = vec3<f32>(x, y - i.lamp.y, -ahead);
      let r2 = max(dot(to, to), 0.2);
      let r = sqrt(r2);
      let c = mix(max(-dot(n, to), 0.0), max(-to.y, 0.0), ground) / r;
      E += vec3<f32>(1.0, 0.93, 0.84) * (i.light.x * low_beam(atan2(x, ahead), atan2(to.y, length(to.xz))) * c / r2 * (1.0 - smoothstep(0.7 * i.lamp.w, i.lamp.w, ahead)));
    } else if (behind > 0.02 && i.light.y > 0.0) {
      let to = vec3<f32>(x, y - i.lamp.y - 0.2, behind);
      let r2 = max(dot(to, to), 0.2);
      let r = sqrt(r2);
      let c = mix(max(-dot(n, to), 0.0), max(-to.y, 0.0), ground) / r;
      E += vec3<f32>(4.1, 0.16, 0.04) * (i.light.y * (behind / r) * c / r2 * (1.0 - smoothstep(4.0, 7.0, behind)));
    }
  }
  // the map was photographed by day: road in the shade is blue from the sky, which lamplight isn't
  let grey = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
  let a = mix(albedo, vec3<f32>(grey), clamp(3.0 * (albedo.b - albedo.r) / max(albedo.b, 1e-4), 0.0, 1.0));
  return vec4<f32>(a * E * (b.scale.w * exp(-b.scale.z * length(p - i.cam)) / PI), 0.0);
}
