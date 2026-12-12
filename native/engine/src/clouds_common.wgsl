// ---- volumetric clouds: shared density code, a port of takram three-clouds clouds.glsl ----
// (node_modules/@takram/three-clouds/src/shaders). Positions are ECEF metres with the
// clouds' altitude correction added, as there. Used by the light pass (atmosphere.wgsl)
// and the cloud shadow-map pass (cloud_shadow.wgsl), group 1.

struct CloudsU {
  // altitudeCorrection (m), w: bottomRadius (m)
  alt_corr: vec4<f32>,
  // coverage, scatteringCoefficient, absorptionCoefficient, enabled (1)
  misc0: vec4<f32>,
  // localWeatherRepeat, localWeatherOffset
  lw: vec4<f32>,
  // shapeRepeat, w: turbulenceDisplacement
  shape_rep: vec4<f32>,
  // shapeOffset, w: mipLevelScale
  shape_off: vec4<f32>,
  // shapeDetailRepeat, w: hazeDensityScale
  det_rep: vec4<f32>,
  // shapeDetailOffset, w: hazeExponent
  det_off: vec4<f32>,
  // turbulenceRepeat, hazeScatteringCoefficient, hazeAbsorptionCoefficient
  turb: vec4<f32>,
  min_layer: vec4<f32>,
  max_layer: vec4<f32>,
  // minIntervalHeights, w: minHeight
  min_int: vec4<f32>,
  // maxIntervalHeights, w: maxHeight
  max_int: vec4<f32>,
  density_scales: vec4<f32>,
  shape_amounts: vec4<f32>,
  detail_amounts: vec4<f32>,
  weather_exp: vec4<f32>,
  shape_bias: vec4<f32>,
  cov_width: vec4<f32>,
  // shadowTopHeight, shadowBottomHeight, cameraHeight, cameraNear
  heights: vec4<f32>,
  layer_mask: vec4<f32>,
  dp_exp: vec4<f32>,
  dp_exponents: vec4<f32>,
  dp_lin: vec4<f32>,
  dp_const: vec4<f32>,
  // maxIterationCount, minStepSize, maxStepSize, maxRayDistance
  march: vec4<f32>,
  // perspectiveStepScale, minDensity, minExtinction, minTransmittance
  march2: vec4<f32>,
  // maxIterationCountToSun, maxIterationCountToGround, minSecondaryStepSize, secondaryStepScale
  sec: vec4<f32>,
  // skyLightScale, groundBounceScale, powderScale, powderExponent
  light: vec4<f32>,
  // maxShadowLengthIterationCount, minShadowLengthStepSize, maxShadowLengthRayDistance, shadowFar
  shl: vec4<f32>,
  // maxShadowFilterRadius, shadow texel size (1 / map size), STBN slice, the AP's shadowRadius
  shf: vec4<f32>,
  // shadowIntervals (x, y) of cascades 0, 1 / cascade 2 + map size
  sh_int0: vec4<f32>,
  sh_int1: vec4<f32>,
  // frame-relative world -> each cascade's clip
  sh_mat0: mat4x4<f32>,
  sh_mat1: mat4x4<f32>,
  sh_mat2: mat4x4<f32>,
  // each cascade's clip -> frame-relative world (the shadow pass)
  inv_sh0: mat4x4<f32>,
  inv_sh1: mat4x4<f32>,
  inv_sh2: mat4x4<f32>,
  // frame-relative world -> the main camera's view (cascade choice)
  view: mat4x4<f32>,
  // shadow pass: maxIterationCount, minStepSize, maxStepSize, opticalDepthTailScale
  sm: vec4<f32>,
  // shadow pass: minDensity, minExtinction, minTransmittance, cameraFar
  sm2: vec4<f32>,
  // frame origin (ECEF m), w: render width
  origin: vec4<f32>,
  // render height, sun direction ECEF
  sun: vec4<f32>,
}

@group(1) @binding(0) var<uniform> cu: CloudsU;
@group(1) @binding(1) var local_weather_tex: texture_2d<f32>;
@group(1) @binding(2) var turbulence_tex: texture_2d<f32>;
@group(1) @binding(3) var shape_tex: texture_3d<f32>;
@group(1) @binding(4) var shape_detail_tex: texture_3d<f32>;
@group(1) @binding(5) var stbn_tex: texture_3d<f32>;
@group(1) @binding(6) var cloud_smp: sampler;

const C_PI: f32 = 3.141592653589793;
const C_RECIPROCAL_PI: f32 = 0.3183098861837907;
const C_RECIPROCAL_PI2: f32 = 0.15915494309189535;
const C_RECIPROCAL_PI4: f32 = 0.07957747154594767;

fn c_bottom() -> f32 { return cu.alt_corr.w; }
fn c_remap01(x: f32, a: f32, b: f32) -> f32 { return clamp((x - a) / (b - a), 0.0, 1.0); }
fn c_remap01v(x: vec4<f32>, a: vec4<f32>, b: vec4<f32>) -> vec4<f32> { return clamp((x - a) / (b - a), vec4<f32>(0.0), vec4<f32>(1.0)); }

// gl_FragCoord.xy of the render (GL rows count from the bottom) for the per-pixel noise
fn c_stbn(frag: vec2<f32>, slice: i32) -> f32 {
  let p = vec2<i32>(floor(frag)) & vec2<i32>(127);
  return textureLoad(stbn_tex, vec3<i32>(p, slice & 63), 0).r;
}

fn c_cube_sphere_uv(position: vec3<f32>) -> vec2<f32> {
  let n = normalize(position);
  let f = abs(n);
  let c = n / max(f.x, max(f.y, f.z));
  var m: vec2<f32>;
  if (f.y > f.x && f.y > f.z) {
    m = select(n.xz, vec2<f32>(-n.x, n.z), c.y > 0.0);
  } else if (f.x > f.y && f.x > f.z) {
    m = select(vec2<f32>(-n.y, n.z), n.yz, c.x > 0.0);
  } else {
    m = select(vec2<f32>(n.x, -n.y), n.xy, c.z > 0.0);
  }
  let m2 = m * m;
  let q = dot(m2.xy, vec2<f32>(-2.0, 2.0)) - 3.0;
  let q2 = q * q;
  var uv: vec2<f32>;
  uv.x = sqrt(1.5 + m2.x - m2.y - 0.5 * sqrt(-24.0 * m2.x + q2)) * select(-1.0, 1.0, m.x > 0.0);
  uv.y = sqrt(6.0 / (3.0 - uv.x * uv.x)) * m.y;
  return uv * 0.5 + 0.5;
}

fn c_inside_intervals(height: f32) -> bool {
  let gt = vec3<f32>(height) > cu.min_int.xyz;
  let lt = vec3<f32>(height) < cu.max_int.xyz;
  return (gt.x && lt.x) || (gt.y && lt.y) || (gt.z && lt.z);
}

struct WeatherSample { height_fraction: vec4<f32>, density: vec4<f32> }

fn c_shape_altering(hf: vec4<f32>, bias: vec4<f32>) -> vec4<f32> {
  let biased = pow(hf, bias);
  let x = clamp(biased * 2.0 - 1.0, vec4<f32>(-1.0), vec4<f32>(1.0));
  return 1.0 - x * x;
}

fn c_sample_weather(uv: vec2<f32>, height: f32, mip: f32, shadow: bool) -> WeatherSample {
  var w: WeatherSample;
  w.height_fraction = c_remap01v(vec4<f32>(height), cu.min_layer, cu.max_layer);
  var lw = pow(textureSampleLevel(local_weather_tex, cloud_smp, uv * cu.lw.xy + cu.lw.zw, mip), cu.weather_exp);
  if (shadow) { lw *= cu.layer_mask; }
  let hs = c_shape_altering(w.height_fraction, cu.shape_bias);
  let factor = 1.0 - cu.misc0.x * hs;
  // remapClamped(x, min1, max1) = saturate((x - min1) / (max1 - min1))
  w.density = c_remap01v(mix(lw, vec4<f32>(1.0), cu.cov_width), factor, factor + cu.cov_width);
  return w;
}

fn c_layer_density(hf: vec4<f32>) -> vec4<f32> {
  return cu.dp_exp * exp(cu.dp_exponents * hf) + cu.dp_lin * hf + cu.dp_const;
}

struct MediaSample { weight: vec4<f32>, scattering: f32, extinction: f32 }

fn c_sample_media(w: WeatherSample, position: vec3<f32>, uv: vec2<f32>, mip: f32, jitter: f32, turb_lod: f32) -> MediaSample {
  var density = w.density;
  let surface_normal = normalize(position);
  let lw_speed = length(cu.lw.zw);
  let evolution = -surface_normal * lw_speed * 2e4;
  let turb_uv = uv * cu.lw.xy * cu.turb.xy;
  let turbulence = cu.shape_rep.w * (textureSampleLevel(turbulence_tex, cloud_smp, turb_uv, turb_lod).rgb * 2.0 - 1.0)
    * dot(density, c_remap01v(w.height_fraction, vec4<f32>(0.3), vec4<f32>(0.0)));
  let shape_pos = (position + evolution + turbulence) * cu.shape_rep.xyz + cu.shape_off.xyz;
  let shape = textureSampleLevel(shape_tex, cloud_smp, shape_pos, 0.0).r;
  density = c_remap01v(density, vec4<f32>(1.0 - shape) * cu.shape_amounts, vec4<f32>(1.0));
  if (mip * 0.5 + (jitter - 0.5) * 0.5 < 0.5) {
    let detail_pos = (position + turbulence) * cu.det_rep.xyz + cu.det_off.xyz;
    let detail = textureSampleLevel(shape_detail_tex, cloud_smp, detail_pos, 0.0).r;
    var modifier = mix(vec4<f32>(pow(detail, 6.0)), vec4<f32>(1.0 - detail), c_remap01v(w.height_fraction, vec4<f32>(0.2), vec4<f32>(0.4)));
    modifier = mix(vec4<f32>(0.0), modifier, cu.detail_amounts);
    density = c_remap01v(density * 2.0, modifier * 0.5, vec4<f32>(1.0));
  }
  density = clamp(density * cu.density_scales * c_layer_density(w.height_fraction), vec4<f32>(0.0), vec4<f32>(1.0));
  var m: MediaSample;
  let sum = density.x + density.y + density.z + density.w;
  m.weight = density / sum;
  m.scattering = sum * cu.misc0.y;
  m.extinction = sum * cu.misc0.z + m.scattering;
  return m;
}

fn c_ray_sphere_first4(origin: vec3<f32>, dir: vec3<f32>, radius: vec4<f32>) -> vec4<f32> {
  let b = 2.0 * dot(dir, origin);
  let c = dot(origin, origin) - radius * radius;
  let disc = b * b - 4.0 * c;
  let mask = step(disc, vec4<f32>(0.0));
  return mix((-b - sqrt(max(vec4<f32>(0.0), disc))) * 0.5, vec4<f32>(-1.0), mask);
}
fn c_ray_sphere_second(origin: vec3<f32>, dir: vec3<f32>, radius: f32) -> f32 {
  let b = 2.0 * dot(dir, origin);
  let c = dot(origin, origin) - radius * radius;
  let disc = b * b - 4.0 * c;
  return select((-b + sqrt(disc)) * 0.5, -1.0, disc < 0.0);
}
struct Hits4 { first: vec4<f32>, second: vec4<f32> }
fn c_ray_sphere_both4(origin: vec3<f32>, dir: vec3<f32>, radius: vec4<f32>) -> Hits4 {
  let b = 2.0 * dot(dir, origin);
  let c = dot(origin, origin) - radius * radius;
  let disc = b * b - 4.0 * c;
  let mask = step(disc, vec4<f32>(0.0));
  let q = sqrt(max(vec4<f32>(0.0), disc));
  return Hits4(mix((-b - q) * 0.5, vec4<f32>(-1.0), mask), mix((-b + q) * 0.5, vec4<f32>(-1.0), mask));
}
