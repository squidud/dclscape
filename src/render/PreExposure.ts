// Pre-exposure (as in Frostbite/Unreal): scale scene radiance by roughly the
// camera's exposure right after the atmosphere has lit it, so every half-float
// buffer downstream (precip, lens blur, sky lights, glare) holds values near
// display range.
//
// Without it, the renderer's units (1 cd/m² ≈ 4.4e-6) put a night street or a
// twilight surface in half-float's subnormal range or below it: banding,
// stair-stepped blocky colour in dark water, and faint light rounded to zero.
//
// runtime.preExposure carries the gain; consumers that work in absolute units
// (exposure, meter, lights added later) divide or multiply by it.

import { Effect } from 'postprocessing'
import { Uniform } from 'three'

const frag = /* glsl */ `
uniform float gain;
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  // Keep every downstream half-float buffer finite: one overflowing specular
  // glint (Inf, or NaN from Inf·0) would otherwise smear across the frame in
  // the blur, glare and metering passes.
  vec3 c = inputColor.rgb * gain;
  // NaN/Inf by their bits: Windows' shader compiler may drop isnan()/isinf() (warning X3577)
  // Too bright to hold stays bright (capped below); only a value that isn't a number goes to black.
  uvec3 b = floatBitsToUint(c);
  if (any(greaterThan(b & uvec3(0x7fffffffu), uvec3(0x7f800000u)))) c = vec3(0.0);
  else c = mix(c, vec3(30000.0), equal(b, uvec3(0x7f800000u)));
  outputColor = vec4(min(c, vec3(30000.0)), inputColor.a);
}
`

export class PreExposureEffect extends Effect {
  constructor() {
    super('PreExposureEffect', frag, { uniforms: new Map([['gain', new Uniform(1)]]) })
  }

  get gain(): number { return this.uniforms.get('gain')!.value as number }
  set gain(v: number) { this.uniforms.get('gain')!.value = v }
}

/** Gain for a camera exposure scale: 1 in daylight (scale ≈ 10), up to 1e6 at night. */
export function preExposureFor(scale: number): number {
  return Math.min(1e6, Math.max(1, scale / 10))
}
