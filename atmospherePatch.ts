// Build-time patch for @takram/three-atmosphere's Bruneton aerial perspective.
//
// GetSkyRadianceToPoint computes the in-scatter between the camera and a scene
// point as S(camera) - T * S(point), two lookups in a scattering table whose
// parameterisation switches at the horizon direction (rays that hit the ground
// vs rays that reach space). For nearby geometry seen within ~1° of the
// horizon, the two halves of the table disagree, so a skyline crossing the
// horizon gets a hard horizontal cut in its haze (visible at dusk as a band:
// buildings pink and washed above the line, dark below).
//
// Whether the infinite ray eventually meets the ground is irrelevant for a
// point a few km away. So for rays just below the horizon we evaluate the same
// distance along a ray tilted just above it (the well-conditioned "sky" half),
// and blend back to the original over a further band below, so steep rays
// that really do end on the ground are untouched.

// (Lengths in the shader are kilometres, its constant `m` is 1: limits below are in km. They used to be
// written as metres, and this fix never reached anything closer than 1 km.)

const ANCHOR = 'RadianceSpectrum GetSkyRadianceToPoint(\n'

// Third fix, after sunset: the glow comes from high, sunlit air far away, while the air in front of a
// near tower lies in the Earth's shadow. S(camera) - T * S(point) is then a small difference of large
// sunset-red lookups, and its error tinted near towers red above the horizon and not below it (a hard
// line across dark glass). dclNearHaze takes the near air's glow from a ray just below the horizon,
// which ends on the ground and stays in that air, and scales it by the haze up to the point.
const WRAPPER = /* glsl */ `
void dclNearHaze(
    const AtmosphereParameters atmosphere,
    const TransmittanceTexture transmittance_texture,
    const ReducedScatteringTexture scattering_texture,
    const ReducedScatteringTexture single_mie_scattering_texture,
    Position camera, const Direction up, const Direction h, const Length r, const Length d,
    const Direction sun_direction, const DimensionlessSpectrum t, inout RadianceSpectrum l) {
  float w = (1.0 - smoothstep(-0.02, 0.02, dot(up, sun_direction))) * (1.0 - smoothstep(8.0, 25.0, d));
  if (w <= 0.0) return;
  Length rl = max(r, atmosphere.bottom_radius + 0.2);
  Number mu = -SafeSqrt(1.0 - (atmosphere.bottom_radius * atmosphere.bottom_radius) / (rl * rl)) - 0.03;
  Position cam = up * rl;
  Direction v = mu * up + SafeSqrt(1.0 - mu * mu) * h;
  DimensionlessSpectrum tLow;
  RadianceSpectrum low = GetSkyRadianceToPointRaw(atmosphere,
      transmittance_texture, scattering_texture, single_mie_scattering_texture,
      cam, cam + v * DistanceToBottomAtmosphereBoundary(atmosphere, rl, mu) * 0.999, 0.0, sun_direction, tLow);
  l = mix(l, low * clamp((vec3(1.0) - t) / max(vec3(1.0) - tLow, vec3(1e-6)), 0.0, 1.0), w);
}

RadianceSpectrum GetSkyRadianceToPoint(
    const AtmosphereParameters atmosphere,
    const TransmittanceTexture transmittance_texture,
    const ReducedScatteringTexture scattering_texture,
    const ReducedScatteringTexture single_mie_scattering_texture,
    Position camera, Position point, const Length shadow_length,
    const Direction sun_direction, out DimensionlessSpectrum transmittance) {
  Length r = length(camera);
  Length d = length(point - camera);
  if (r >= atmosphere.top_radius || d < 0.001) {
    return GetSkyRadianceToPointRaw(atmosphere, transmittance_texture,
        scattering_texture, single_mie_scattering_texture,
        camera, point, shadow_length, sun_direction, transmittance);
  }
  vec3 up = camera / r;
  Direction v = (point - camera) / d;
  Number mu = dot(up, v);
  Number muH = -SafeSqrt(1.0 -
      (atmosphere.bottom_radius * atmosphere.bottom_radius) / (r * r));
  // DCLScape: the band below the horizon that gets re-evaluated, and the
  // blend width back to the original lookup.
  const Number band = 0.018;
  const Number blend = 0.012;
  Number muSky = muH + 0.006;
  vec3 h = v - mu * up;
  float hl = length(h);
  h = hl > 1e-6 ? h / hl : normalize(cross(up, vec3(0.0, 0.0, 1.0)));
  if (mu >= muSky || mu < muH - band - blend) {
    RadianceSpectrum l = GetSkyRadianceToPointRaw(atmosphere, transmittance_texture,
        scattering_texture, single_mie_scattering_texture,
        camera, point, shadow_length, sun_direction, transmittance);
    if (mu >= muSky) dclNearHaze(atmosphere, transmittance_texture, scattering_texture,
        single_mie_scattering_texture, camera, up, h, r, d, sun_direction, transmittance, l);
    return l;
  }
  Direction vSky = muSky * up + SafeSqrt(1.0 - muSky * muSky) * h;
  DimensionlessSpectrum tSky;
  RadianceSpectrum lSky = GetSkyRadianceToPointRaw(atmosphere,
      transmittance_texture, scattering_texture, single_mie_scattering_texture,
      camera, camera + vSky * d, shadow_length, sun_direction, tSky);
  dclNearHaze(atmosphere, transmittance_texture, scattering_texture,
      single_mie_scattering_texture, camera, up, h, r, d, sun_direction, tSky, lSky);
  Number k = smoothstep(muH - band - blend, muH - band, mu);
  if (k >= 1.0) {
    transmittance = tSky;
    return lSky;
  }
  DimensionlessSpectrum tRaw;
  RadianceSpectrum lRaw = GetSkyRadianceToPointRaw(atmosphere,
      transmittance_texture, scattering_texture, single_mie_scattering_texture,
      camera, point, shadow_length, sun_direction, tRaw);
  transmittance = mix(tRaw, tSky, k);
  return mix(lRaw, lSky, k);
}
`

const NEXT = '\nIrradianceSpectrum GetSunAndSkyIrradiance('

// Second fix, inside the raw function, for steep rays that DO end on the ground
// (looking down at water or streets). There S(camera) − T·S(point) subtracts two
// large, nearly equal lookups, and with the sun near or below the horizon (dusk),
// where the table is least precise, the difference swings: concentric rings on
// flat water, absent in the Unlit view. For ground-hitting rays, take the whole
// ray's in-scatter from the one camera lookup and scale it by the share of the
// ray's extinction before the point, (1 − T(d)) / (1 − T(ground)). Exact when
// the point is the ground itself; within a few per cent for buildings seen from
// a low camera.
// Under clouds (shadow_length > 0) the last stretch of the ray gets no direct sun: single
// scattering counts only up to there, as in the original for sky rays. Without it near walls
// were hazier below the horizon than above it: a hard line across them.
const KEEP_AT = '  IrradianceSpectrum single_mie_scattering_p;\n  IrradianceSpectrum scattering_p = GetCombinedScattering('
const KEEP = '  IrradianceSpectrum dcl_S = scattering;\n  IrradianceSpectrum dcl_M = single_mie_scattering;\n'
const OVERRIDE_AT = '  // Hack to avoid rendering artifacts when the sun is below the horizon.'
const OVERRIDE = /* glsl */ `  if (ray_r_mu_intersects_ground) {
    Length dcl_dg = DistanceToBottomAtmosphereBoundary(atmosphere, r, mu);
    DimensionlessSpectrum dcl_Tg = GetTransmittance(atmosphere, transmittance_texture, r, mu, dcl_dg, true);
    vec3 dcl_k = clamp((vec3(1.0) - transmittance) / max(vec3(1.0) - dcl_Tg, vec3(1e-6)), 0.0, 1.0);
    vec3 dcl_ks = clamp((vec3(1.0) - shadow_transmittance) / max(vec3(1.0) - dcl_Tg, vec3(1e-6)), 0.0, 1.0);
    #ifdef HAS_HIGHER_ORDER_SCATTERING_TEXTURE
    vec3 dcl_L = (dcl_S - higher_order_scattering) * dcl_ks + higher_order_scattering * dcl_k;
    #else
    vec3 dcl_L = dcl_S * dcl_ks;
    #endif
    scattering = dcl_L;
    single_mie_scattering = dcl_M * dcl_ks;
  }
`

/** insert `text` right before the single occurrence of `find` */
function before(code: string, find: string, text: string): string {
  const i = code.indexOf(find)
  if (i < 0 || code.indexOf(find, i + 1) >= 0) throw new Error(`atmospherePatch: anchor missing or not unique (${find.trim().slice(0, 40)}); takram changed, re-check the patch`)
  return code.slice(0, i) + text + code.slice(i)
}

export function patchAtmosphere(code: string): string | null {
  if (!code.includes(ANCHOR) || code.includes('GetSkyRadianceToPointRaw')) return null
  let renamed = code.replace(ANCHOR, 'RadianceSpectrum GetSkyRadianceToPointRaw(\n')
  renamed = before(renamed, KEEP_AT, KEEP)
  renamed = before(renamed, OVERRIDE_AT, OVERRIDE)
  const at = renamed.indexOf(NEXT, renamed.indexOf('GetSkyRadianceToPointRaw('))
  if (at < 0) throw new Error('atmospherePatch: insertion point not found; takram changed, re-check the patch')
  return renamed.slice(0, at) + WRAPPER + renamed.slice(at)
}

// ---------------------------------------------------------------------------
// Cast sun shadows (src/render/SunShadows.ts). The aerial perspective lights
// the tiles in post: sun irradiance by the normal, plus sky irradiance. With
// DCL_SUN_SHADOW defined it also multiplies the sun term by the visibility
// read from two distance maps rendered from the sun. Positions stay in the
// camera's view space; the maps' matrices take them from there to sun space.

const AP_SUN_AT = '  #ifdef HAS_SHADOW\n  sunIrradiance *= sunTransmittance;\n  #endif // HAS_SHADOW\n'
const AP_SUN = '  #if defined(HAS_SHADOW) || defined(DCL_SUN_SHADOW)\n  sunIrradiance *= sunTransmittance;\n  #endif\n'

// Light the sunlit ground and buildings throw back. Without it a wall in shade sees only the blue sky (which
// itself gives walls just half: the lower half of what they face was black), so shade came out far too dark and
// blue. The surroundings count as one flat ground of a city's average colour, partly in the sun. Same in the
// engine: atmosphere.wgsl.
const AP_BOUNCE_AT = '  return diffuse * (sunIrradiance + skyIrradiance);\n'
const AP_BOUNCE = `  #ifdef DCL_BOUNCE
  vec3 dclUp = normalize(positionECEF);
  vec3 dclSkyH;
  vec3 dclSunH = GetSunAndSkyIrradiance(positionECEF, dclUp, sunDirection, dclSkyH);
  skyIrradiance += (dclSunH * dclBounce.y + dclSkyH) * mix(vec3(0.2, 0.185, 0.165), vec3(0.75), dclBounce.z) * (dclBounce.x * 0.5 * (1.0 - dot(normalize(normal), dclUp)));
  #endif
`
const AP_BOUNCE_U_AT = 'vec3 getSunSkyIrradiance(\n'
const AP_BOUNCE_U = '#ifdef DCL_BOUNCE\nuniform vec3 dclBounce; // strength, how much of the ground the sun reaches, snow on it\n#endif\n'

const AP_FUNCS_AT = 'void mainImage(const vec4 inputColor, const vec2 uv, out vec4 outputColor) {\n'
const AP_FUNCS = /* glsl */ `#ifdef DCL_SUN_SHADOW
uniform sampler2D dclShadow; // near map on the left half, far on the right
uniform mat4 dclShadowView0;
uniform mat4 dclShadowView1;
uniform vec2 dclShadowRadius;
uniform vec4 dclShadowShift;
uniform float dclShadowTexel;
uniform float dclShadowOn;
uniform float dclShadowDebug; // dev: 1 shows sun visibility (red) and n·l (green)

// x: 1 lit, 0 shadowed; y: how much this map counts here (0 outside, 1 well inside)
vec2 dclCascade(float slot, mat4 toSun, float radius, vec2 shift, vec3 viewPos, vec3 viewNormal, float slopeK) {
  float texel = 2.0 * radius * dclShadowTexel;
  // push the receiver off its surface along the normal: no self-shadow acne
  vec3 q = (toSun * vec4(viewPos + viewNormal * texel * 1.5, 1.0)).xyz;
  vec2 st = q.xy / (2.0 * radius) + 0.5;
  if (st.x < 0.003 || st.y < 0.003 || st.x > 0.997 || st.y > 0.997) return vec2(1.0, 0.0);
  float d = -q.z;
  // slope-scaled: at a grazing sun one texel spans tan(angle) texels of depth
  float bias = texel * (0.75 + 1.5 * slopeK) + 0.2;
  float lit = 0.0;
  for (int i = -1; i <= 1; i++) {
    for (int j = -1; j <= 1; j++) {
      vec2 t = st + vec2(float(i), float(j)) * dclShadowTexel;
      float o = texture(dclShadow, vec2((t.x + slot) * 0.5, t.y)).r;
      lit += (o <= 0.0 || d - bias <= o) ? 1.0 : 0.0;
    }
  }
  return vec2(lit / 9.0, smoothstep(0.465, 0.38, max(abs(st.x - 0.5 - shift.x), abs(st.y - 0.5 - shift.y))));
}

float dclSunVisibility(vec3 viewPos, vec3 viewNormal, float nl) {
  if (dclShadowOn <= 0.0) return 1.0;
  float c = clamp(abs(nl), 0.05, 1.0);
  float slopeK = min(sqrt(1.0 - c * c) / c, 12.0);
  // the sharp map blends into the wide one, and the wide one into no shadow at its far edge. (Each
  // used to fade to lit at its own edge: a band without shadows around the sharp map, moving with the camera.)
  vec2 n = dclCascade(0.0, dclShadowView0, dclShadowRadius.x, dclShadowShift.xy, viewPos, viewNormal, slopeK);
  float v = n.x;
  if (n.y < 1.0) {
    vec2 f = dclCascade(1.0, dclShadowView1, dclShadowRadius.y, dclShadowShift.zw, viewPos, viewNormal, slopeK);
    v = mix(mix(1.0, f.x, f.y), n.x, n.y);
  }
  return mix(1.0, v, dclShadowOn);
}
#endif

`

const AP_APPLY_AT = '  float sunTransmittance = 1.0;\n  #endif // HAS_SHADOW\n'
const AP_APPLY = `  #ifdef DCL_SUN_SHADOW
  float dclVis = dclSunVisibility(viewPosition, viewNormal, dot(normalize(normalECEF), sunDirection));
  sunTransmittance *= dclVis;
  if (dclShadowDebug > 0.5) {
    outputColor = vec4(dclVis, max(dot(normalize(normalECEF), sunDirection), 0.0), 0.0, 1.0);
    return;
  }
  #endif
`

// Vehicles are lit when they are drawn and carry alpha 0.25 (GroundTraffic.tsx MARK_LIT): keep them as they are.
const AP_MASK_AT = '  float lightingMask = texture(lightingMaskBuffer, uv).LIGHTING_MASK_CHANNEL_;\n'
const AP_MASK = '  if (abs(inputColor.a - 0.25) < 0.02) lightingMask = 0.0;\n'
const AP_OUT_AT = '  outputColor = vec4(radiance, inputColor.a);\n'
const AP_OUT = '  outputColor = vec4(radiance, abs(inputColor.a - 0.25) < 0.02 ? 1.0 : inputColor.a);\n'

export function patchAerialPerspective(code: string): string | null {
  if (!code.includes(AP_SUN_AT) || code.includes('dclSunVisibility')) return null
  let out = code.replace(AP_SUN_AT, AP_SUN)
  out = before(out, AP_FUNCS_AT, AP_FUNCS)
  for (const a of [AP_MASK_AT, AP_OUT_AT, AP_BOUNCE_AT, AP_BOUNCE_U_AT]) if (out.split(a).length !== 2) throw new Error('atmospherePatch: anchor missing or not unique; takram changed, re-check the patch')
  out = out.replace(AP_BOUNCE_AT, AP_BOUNCE + AP_BOUNCE_AT).replace(AP_BOUNCE_U_AT, AP_BOUNCE_U + AP_BOUNCE_U_AT)
  out = out.replace(AP_MASK_AT, AP_MASK_AT + AP_MASK).replace(AP_OUT_AT, AP_OUT)
  const i = out.indexOf(AP_APPLY_AT)
  if (i < 0 || out.indexOf(AP_APPLY_AT, i + 1) >= 0) throw new Error('atmospherePatch: sun-shadow anchor missing or not unique; takram changed, re-check the patch')
  return out.slice(0, i + AP_APPLY_AT.length) + AP_APPLY + out.slice(i + AP_APPLY_AT.length)
}
