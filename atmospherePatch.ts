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

const ANCHOR = 'RadianceSpectrum GetSkyRadianceToPoint(\n'

const WRAPPER = /* glsl */ `
RadianceSpectrum GetSkyRadianceToPoint(
    const AtmosphereParameters atmosphere,
    const TransmittanceTexture transmittance_texture,
    const ReducedScatteringTexture scattering_texture,
    const ReducedScatteringTexture single_mie_scattering_texture,
    Position camera, Position point, const Length shadow_length,
    const Direction sun_direction, out DimensionlessSpectrum transmittance) {
  Length r = length(camera);
  Length d = length(point - camera);
  if (r >= atmosphere.top_radius || d < 1.0 * m) {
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
  if (mu >= muSky || mu < muH - band - blend) {
    return GetSkyRadianceToPointRaw(atmosphere, transmittance_texture,
        scattering_texture, single_mie_scattering_texture,
        camera, point, shadow_length, sun_direction, transmittance);
  }
  vec3 h = v - mu * up;
  float hl = length(h);
  h = hl > 1e-6 ? h / hl : normalize(cross(up, vec3(0.0, 0.0, 1.0)));
  Direction vSky = muSky * up + SafeSqrt(1.0 - muSky * muSky) * h;
  DimensionlessSpectrum tSky;
  RadianceSpectrum lSky = GetSkyRadianceToPointRaw(atmosphere,
      transmittance_texture, scattering_texture, single_mie_scattering_texture,
      camera, camera + vSky * d, shadow_length, sun_direction, tSky);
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
// a low camera. Blended back to the original above 2–5 km altitude.
const KEEP_AT = '  IrradianceSpectrum single_mie_scattering_p;\n  IrradianceSpectrum scattering_p = GetCombinedScattering('
const KEEP = '  IrradianceSpectrum dcl_S = scattering;\n  IrradianceSpectrum dcl_M = single_mie_scattering;\n'
const OVERRIDE_AT = '  // Hack to avoid rendering artifacts when the sun is below the horizon.'
const OVERRIDE = /* glsl */ `  if (ray_r_mu_intersects_ground) {
    Length dcl_dg = DistanceToBottomAtmosphereBoundary(atmosphere, r, mu);
    DimensionlessSpectrum dcl_Tg = GetTransmittance(atmosphere, transmittance_texture, r, mu, dcl_dg, true);
    vec3 dcl_k = clamp((vec3(1.0) - transmittance) / max(vec3(1.0) - dcl_Tg, vec3(1e-6)), 0.0, 1.0);
    float dcl_w = 1.0 - smoothstep(2000.0 * m, 5000.0 * m, r - atmosphere.bottom_radius);
    scattering = mix(scattering, dcl_S * dcl_k, dcl_w);
    single_mie_scattering = mix(single_mie_scattering, dcl_M * dcl_k, dcl_w);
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
