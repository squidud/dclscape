// Live water: animated waves, reflections and sun glint on the 3D tiles'
// (still, photographed) water.
//
// 1. WaterMaskPass runs before the aerial perspective, while the colour buffer
//    still holds the tiles' own texture colours. Water there is dark blue or
//    teal on flat, upward-facing ground. (After lighting, shadowed asphalt
//    lit only by the blue sky would pass the same colour test.)
// 2. WaterEffect runs after lighting. On masked pixels it bends the surface
//    normal with a set of wind-driven waves fixed in the world, then mixes
//    the photographed water (as the body colour) with a reflection by
//    Fresnel: buildings come from a short screen-space trace against the depth
//    buffer, the sky from the sky pixels on screen. The sun adds a GGX glint,
//    darkened where the cast-shadow maps say the sun is hidden.

import { BlendFunction, Effect, EffectAttribute, Pass } from 'postprocessing'
import {
  Camera, Matrix3, Matrix4, ShaderMaterial, Texture, Uniform, UnsignedByteType, Vector2, Vector3, Vector4, WebGLRenderTarget,
  type WebGLRenderer,
} from 'three'
import { enu, geoToECEF } from '../lib/geo'
import { FACADE_RECT_GLSL } from './facadeGlass'

const maskFrag = /* glsl */ `
#include <packing>
uniform sampler2D inputBuffer;
uniform sampler2D normalBuffer;
uniform vec3 upView;
uniform vec2 texel;
// mapped water (OpenStreetMap areas) in the street map's ENU frame
uniform sampler2D depthBuffer;
uniform float cameraNear;
uniform float cameraFar;
uniform mat4 projInv;
uniform sampler2D waterMap;
uniform mat3 viewToEnu;
uniform vec3 camEnu;
uniform vec4 mapRect; // x, y: height of the mapped water, ± (0: unknown), z: half size, w: has map
varying vec2 vUv;

// xyz in the street map's frame, w: distance along the view axis (0: sky)
vec4 mapPoint(vec2 uv) {
  float d = texture(depthBuffer, uv).r;
  if (d >= 0.99999) return vec4(0.0);
  float vz = perspectiveDepthToViewZ(d, cameraNear, cameraFar);
  vec4 r = projInv * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  vec3 dir = r.xyz / r.w;
  return vec4(camEnu + viewToEnu * (dir * (vz / dir.z)), -vz);
}

// dark ground at the height of the mapped water (waterLevel.ts; the earth curves away)
float atLevel(vec2 uv) {
  vec4 p = mapPoint(uv);
  if (p.w <= 0.0) return 0.0;
  float lum = dot(texture(inputBuffer, uv).rgb, vec3(0.2126, 0.7152, 0.0722));
  return (1.0 - smoothstep(mapRect.y, mapRect.y + 0.8, abs(p.z + dot(p.xy, p.xy) / 12742000.0 - mapRect.x))) * (1.0 - smoothstep(0.24, 0.32, lum));
}

// w: the map's water, 0.5 where a bridge crosses it (or at a shoreline): what lies at the water's height is water
float underDeck(float w, vec3 p) {
  float at = mapRect.y <= 0.0 ? 0.0 : 1.0 - smoothstep(mapRect.y, mapRect.y + 0.8, abs(p.z + dot(p.xy, p.xy) / 12742000.0 - mapRect.x));
  return mix(max(0.0, 2.0 * w - 1.0), min(1.0, 2.0 * w), at);
}

float mappedAt(vec2 uv) {
  if (mapRect.w < 0.5) return 0.0;
  vec4 p = mapPoint(uv);
  if (p.w <= 0.0) return 0.0;
  vec3 pE = p.xyz;
  vec2 m = pE.xy / (2.0 * mapRect.z) + 0.5;
  if (m.x <= 0.0 || m.y <= 0.0 || m.x >= 1.0 || m.y >= 1.0) {
    // past the map: at the height of the mapped water, and wide: still so 40 and 80 m to one side
    if (mapRect.y <= 0.0 || mapRect.y > 3.3) return 0.0;
    float here = atLevel(uv);
    if (here <= 0.0) return 0.0;
    vec2 s = vec2(40.0 / (p.w * 2.0 * projInv[0][0]), 0.0);
    return here * max(min(atLevel(uv - s), atLevel(uv - 2.0 * s)), min(atLevel(uv + s), atLevel(uv + 2.0 * s)));
  }
  return underDeck(texture(waterMap, m).r, pE);
}

float waterAt(vec2 uv) {
  vec3 a = texture(inputBuffer, uv).rgb;
  vec3 nRaw = texture(normalBuffer, uv).xyz;
  if (nRaw == vec3(0.0)) return 0.0;
  vec3 n = normalize(nRaw * 2.0 - 1.0);
  float lum = dot(a, vec3(0.2126, 0.7152, 0.0722));
  float blue = smoothstep(0.12, 0.35, (a.b - a.r) / max(a.b, 0.01));
  float notLeaf = step(a.g, a.b * 1.3 + 0.01);
  float dark = 1.0 - smoothstep(0.24, 0.4, lum);
  float flat_ = smoothstep(0.985, 0.998, dot(n, upView));
  // water the map knows about, whatever its colour (the Thames is brown):
  // still flat and not bright (boats, foam, piers)
  float mapped = smoothstep(0.4, 0.9, mappedAt(uv)) * (1.0 - smoothstep(0.38, 0.55, lum));
  return max(blue * dark, mapped) * notLeaf * flat_;
}

void main() {
  // a small cross average: drops single-pixel speckles, keeps shorelines
  float m = waterAt(vUv) * 0.4
    + (waterAt(vUv + vec2(texel.x, 0.0)) + waterAt(vUv - vec2(texel.x, 0.0))
     + waterAt(vUv + vec2(0.0, texel.y)) + waterAt(vUv - vec2(0.0, texel.y))) * 0.15;
  // g,b,a: the unlit tile colour (sqrt-encoded for 8 bits), used as albedo
  // by later passes (lightning flashes)
  vec3 alb = sqrt(clamp(texture(inputBuffer, vUv).rgb, 0.0, 1.0));
  gl_FragColor = vec4(waterAt(vUv) * smoothstep(0.55, 0.85, m), alb);
}`

const maskVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }`

/** Classifies water from the unlit tile colours; leaves the frame untouched. */
export class WaterMaskPass extends Pass {
  readonly target = new WebGLRenderTarget(1, 1, { type: UnsignedByteType, depthBuffer: false })
  readonly material = new ShaderMaterial({
    vertexShader: maskVert,
    fragmentShader: maskFrag,
    uniforms: {
      inputBuffer: new Uniform(null),
      normalBuffer: new Uniform(null),
      upView: new Uniform(new Vector3(0, 1, 0)),
      texel: new Uniform(new Vector2(1, 1)),
      depthBuffer: new Uniform(null),
      cameraNear: new Uniform(1),
      cameraFar: new Uniform(1e7),
      projInv: new Uniform(new Matrix4()),
      waterMap: new Uniform(null),
      viewToEnu: new Uniform(new Matrix3()),
      camEnu: new Uniform(new Vector3()),
      mapRect: new Uniform(new Vector4()),
    },
    depthTest: false,
    depthWrite: false,
  })

  constructor() {
    super('WaterMaskPass')
    this.fullscreenMaterial = this.material
    this.needsSwap = false
    this.needsDepthTexture = true
  }

  override setDepthTexture(depthTexture: Texture): void { this.material.uniforms.depthBuffer.value = depthTexture }

  /** the street map (mapped water) and its frame, shared with the city lights */
  useMap(o: { waterMap: Texture; viewToEnu: Uniform; camEnu: Uniform; mapRect: Uniform }): void {
    const u = this.material.uniforms
    u.waterMap.value = o.waterMap
    u.viewToEnu = o.viewToEnu
    u.camEnu = o.camEnu
    u.mapRect = o.mapRect
  }

  setCamera(cam: { near: number; far: number; projectionMatrixInverse: Matrix4 }): void {
    const u = this.material.uniforms
    u.cameraNear.value = cam.near
    u.cameraFar.value = cam.far
    ;(u.projInv.value as Matrix4).copy(cam.projectionMatrixInverse)
  }

  override render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    this.material.uniforms.inputBuffer.value = inputBuffer.texture
    renderer.setRenderTarget(this.target)
    renderer.render(this.scene, this.camera)
  }

  override setSize(width: number, height: number): void {
    this.target.setSize(width, height)
    ;(this.material.uniforms.texel.value as Vector2).set(1 / width, 1 / height)
  }

  override dispose(): void { super.dispose(); this.target.dispose(); this.material.dispose() }
}

const waterFrag = /* glsl */ `
uniform sampler2D waterMask;
uniform mat4 proj;
uniform mat4 projInv;
uniform mat3 viewToEnu;
uniform vec3 camEnu;
uniform vec3 sunView;
uniform vec3 sunE;        // direct sun irradiance (scene units), clouds included
uniform float time;
uniform vec2 windDir;     // ENU, unit
uniform float windSpeed;  // m/s at 10 m
uniform float waveHeight; // user scale: 0 calm mirror, 1 natural for the wind, 3 rough
// The waves' lengths follow these, which stay the same for the whole shot: the waves are placed from a point that can
// be kilometres away, and out there the smallest change of length makes them race.
uniform float waveWind;   // the strongest windSpeed of the shot
uniform float waveTall;   // the largest waveHeight of the shot
uniform float waveTurn;   // windDir as an angle (rad) when it has keyframes, else -1
uniform float reflectK;   // user scale of the reflection (sky, scene and sun): 1 physical
uniform float pxAngle;
uniform float strength;
uniform int waterRays;     // reflected rays per pixel of water
uniform float shadowOn;
uniform sampler2D dclShadow;
uniform mat4 dclShadowView0;
uniform mat4 dclShadowView1;
uniform vec2 dclShadowRadius;
uniform vec4 dclShadowShift;
uniform float dclShadowTexel;
// mapped water by kind (street map frame): r any, g river, b still, a harbour
uniform sampler2D waterMap;
uniform mat3 viewToEnuM;
uniform vec3 camEnuM;
uniform vec4 mapRectM;  // z: half size, w: has map
uniform float ocean;    // 1: the sea is near, so unmapped open water is ocean
// the city lights' street map in the same frame: where there are buildings (as the night windows decide it)
uniform sampler2D lightMapM;  // a: built up along the mapped streets
uniform sampler2D groundMapM; // g: local urban density
uniform sampler2D bridgeMapM; // r: bridges over water
uniform float minorRadiusM;   // m: residential streets are mapped within this radius
uniform float urbanFarM;      // urban density beyond the mapped area
uniform sampler2D normalBuffer; // view-space normals (glass facades)
uniform float air;      // how fast light is lost to the air (1/m)
uniform float glassK;   // building glass reflectivity: 0 none, 1 physical, 2 mirror
uniform vec3 glassMix;  // user scales: x sun glint, y brightness of what is mirrored, z the distant buildings' sheen
#ifdef GLASS_MAP
// glass found by the window model (src/glass/glassMarks.ts); r: glass, g: weight, ba: the pane's facing
uniform sampler2D glassMap;
uniform float glassReach; // how far off (m) walls have their windows (0: no limit)
uniform sampler2D glassSky;    // the city and sky around the camera, every direction, in the map's frame
uniform mat3 glassToView;
uniform float glassGain;
uniform float glassShow;
#endif

const float PI_ = 3.14159265;

// x: lit, y: how much this map counts here (as atmospherePatch.ts dclCascade)
vec2 shadowCascade(float slot, mat4 toSun, float radius, vec2 shift, vec3 p, float slopeK) {
  vec3 q = (toSun * vec4(p, 1.0)).xyz;
  vec2 st = q.xy / (2.0 * radius) + 0.5;
  if (st.x < 0.003 || st.y < 0.003 || st.x > 0.997 || st.y > 0.997) return vec2(1.0, 0.0);
  float o = texture(dclShadow, vec2((st.x + slot) * 0.5, st.y)).r;
  float texel = 2.0 * radius * dclShadowTexel;
  return vec2((o <= 0.0 || -q.z - (texel * (1.0 + 1.5 * slopeK) + 0.3) <= o) ? 1.0 : 0.0, smoothstep(0.465, 0.38, max(abs(st.x - 0.5 - shift.x), abs(st.y - 0.5 - shift.y))));
}

float sunVisible(vec3 p, float nl) {
  if (shadowOn <= 0.0) return 1.0;
  float c = clamp(abs(nl), 0.05, 1.0);
  float slopeK = min(sqrt(1.0 - c * c) / c, 12.0);
  vec2 n = shadowCascade(0.0, dclShadowView0, dclShadowRadius.x, dclShadowShift.xy, p, slopeK);
  if (n.y >= 1.0) return n.x;
  vec2 f = shadowCascade(1.0, dclShadowView1, dclShadowRadius.y, dclShadowShift.zw, p, slopeK);
  return mix(mix(1.0, f.x, f.y), n.x, n.y);
}

#ifdef CLOUD_SHADOW
// The clouds' shadow on the water: the sun glint is direct sunlight, so it
// fades under a cloud like the lit ground does. The same lookup as the aerial
// perspective's ground shadow (takram aerialPerspectiveEffect.frag), on the
// clouds' shadow maps (r front depth, g mean extinction, b max optical depth).
uniform highp sampler2DArray cloudShadow;
uniform vec2 cloudIntervals[CLOUD_CASCADES];
uniform mat4 cloudMatrices[CLOUD_CASCADES];
uniform float cloudFar;
uniform float cloudTop;     // bottom radius + top of the shadows (m)
uniform mat4 cloudWorldToECEF;
uniform vec3 cloudAltCorr;  // m
uniform vec3 cloudSun;      // ECEF
uniform mat4 cloudViewToWorld;

float cloudSunTransmittance(vec3 viewPos) {
  vec3 world = (cloudViewToWorld * vec4(viewPos, 1.0)).xyz;
  vec3 p = (cloudWorldToECEF * vec4(world, 1.0)).xyz + cloudAltCorr;
  float b = dot(p, cloudSun);
  float disc = b * b - (dot(p, p) - cloudTop * cloudTop);
  if (disc < 0.0) return 1.0;
  float toTop = -b + sqrt(disc);
  if (toTop <= 0.0) return 1.0;
  // faded cascade index (three-geospatial getFadedCascadeIndex), jittered per pixel
  float depth = (viewPos.z + cameraNear) / (cameraNear - cloudFar);
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  int next = -1, prev = -1;
  float alpha = 0.0;
  for (int i = 0; i < CLOUD_CASCADES; ++i) {
    vec2 iv = cloudIntervals[i];
    float edge = depth < (iv.x + iv.y) * 0.5 ? iv.x : iv.y;
    float margin = edge * edge * 0.5;
    iv += margin * vec2(-0.5, 0.5);
    if (i < CLOUD_CASCADES - 1) {
      if (depth >= iv.x && depth < iv.y) { prev = next; next = i; alpha = clamp(min(depth - iv.x, iv.y - depth) / margin, 0.0, 1.0); }
    } else if (depth >= iv.x) { prev = next; next = i; alpha = clamp((depth - iv.x) / margin, 0.0, 1.0); }
  }
  int k = jitter <= alpha ? next : prev;
  if (k < 0) return 1.0;
  vec4 c = cloudMatrices[k] * vec4(world, 1.0);
  vec2 st = c.xy / c.w * 0.5 + 0.5;
  if (st.x < 0.0 || st.y < 0.0 || st.x > 1.0 || st.y > 1.0) return 1.0;
  vec4 s = texture(cloudShadow, vec3(st, float(k)));
  return exp(-min(s.b, s.g * max(0.0, toTop - s.r)));
}
#endif

// whole-number hash of a cell: the same in the viewport and the render engine (sin() of large numbers was not)
float cellHash(vec2 p) { uvec2 q = uvec2(ivec2(floor(p + 0.5))) * uvec2(1597334673u, 3812015801u); return float((q.x ^ q.y) * 1597334673u) * 2.3283064e-10; }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = cellHash(i);
  float b = cellHash(i + vec2(1.0, 0.0));
  float c = cellHash(i + vec2(0.0, 1.0));
  float d = cellHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 2.0 - 1.0;
}

// The way wave i runs (xy) and how much of it there is (z). A long wave can't be turned round: all of it would have to
// swing about the point it is placed from. While the wind's direction has keyframes each wave dies down and comes back
// 20 degrees on, some now and some a little later.
vec3 waveWay(float i) {
  if (waveTurn < 0.0) return vec3(windDir, 1.0);
  float turn = 2.0 * PI_ / 18.0, own = fract(i * 0.618), q = waveTurn / turn + own, f = fract(q);
  float a = (floor(q) + 0.5 - own) * turn;
  return vec3(sin(a), cos(a), smoothstep(0.0, 0.3, f) * smoothstep(0.0, 0.3, 1.0 - f));
}

vec3 viewAt(vec2 uv, float d) {
  vec4 vp = projInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return vp.xyz / vp.w;
}

// sky radiance in direction r (view space): the sky pixels already on screen
vec3 skyToward(vec3 r, vec3 fallback) {
  vec4 c = proj * vec4(r * 1e5, 1.0);
  vec2 s = c.w > 0.0 ? c.xy / c.w * 0.5 + 0.5 : vec2(0.5, 1.0);
  s.x = clamp(s.x, 0.002, 0.998);
  float y0 = clamp(s.y, 0.0, 0.998);
  // a direction above the frame is higher in the sky than any sky pixel we
  // can read: the clear sky darkens away from the bright horizon haze
  float above = max(s.y - 0.998, 0.0);
  float darken = mix(1.0, 0.55, clamp(above * 0.8, 0.0, 1.0));
  for (int i = 0; i < 6; i++) {
    float y = mix(y0, 0.998, float(i) / 5.0);
    if (readDepth(vec2(s.x, y)) >= 0.9999999) return texture(inputBuffer, vec2(s.x, y)).rgb * darken;
  }
  return fallback;
}

// screen-space trace of a reflected ray: the colour of the first solid thing
// (not the water itself) it passes behind
bool traceHit(vec3 p0, vec3 R, float dist, out vec3 col) {
  col = vec3(0.0);
  float t = max(1.0, dist * 0.01);
  for (int i = 0; i < 28; i++) {
    vec3 p = p0 + R * t;
    vec4 c = proj * vec4(p, 1.0);
    if (c.w <= 0.0) return false;
    vec2 s = c.xy / c.w * 0.5 + 0.5;
    if (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0) return false;
    float d = readDepth(s);
    if (d < 0.9999999) {
      vec3 q = viewAt(s, d);
      if (p.z < q.z && q.z - p.z < t * 0.35 + 2.0 && texture(waterMask, s).r < 0.5) {
        col = texture(inputBuffer, s).rgb;
        return true;
      }
    }
    t *= 1.22;
  }
  return false;
}

#ifdef GLASS_MAP
// What a pane mirrors. First the surroundings: a panorama of the real city and sky around the camera
// (src/glass/glassCity.ts). Steady, whatever the frame shows. The panorama is seen from the camera and the ray
// starts at the wall: assume it meets something about 250 m on.
vec3 mirrorAround(vec3 p, vec3 R) {
  vec3 at = transpose(glassToView) * (p + R * 250.0);
  vec3 r = normalize(at);
  return texture(glassSky, vec2(atan(r.y, r.x) / 6.2831853 + 0.5, asin(clamp(r.z, -1.0, 1.0)) / 3.14159265 + 0.5)).rgb * glassGain;
}
// Then what stands in front of it, as far as the frame shows it. w: how much to trust it, falling to 0
// towards the frame's edges, so nothing pops in or out as the camera moves.
vec4 mirrorHit(vec3 p0, vec3 R, float dist) {
  float t = max(1.5, dist * 0.012), was = 0.0;
  for (int i = 0; i < 44; i++) {
    vec3 p = p0 + R * t;
    vec4 c = proj * vec4(p, 1.0);
    vec2 s = c.xy / c.w * 0.5 + 0.5;
    if (c.w <= 0.0 || s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0) return vec4(0.0);
    float d = readDepth(s);
    if (d < 0.9999999 && p.z < viewAt(s, d).z) {
      float a = was, b = t;
      for (int k = 0; k < 6; k++) {
        float m = 0.5 * (a + b);
        c = proj * vec4(p0 + R * m, 1.0); s = c.xy / c.w * 0.5 + 0.5; d = readDepth(s);
        if (d < 0.9999999 && (p0 + R * m).z < viewAt(s, d).z) b = m; else a = m;
      }
      p = p0 + R * b; c = proj * vec4(p, 1.0); s = c.xy / c.w * 0.5 + 0.5; d = readDepth(s);
      float gap = viewAt(s, d).z - p.z;
      vec3 nh = texture(normalBuffer, s).xyz;
      // on the surface, and on its front (behind an edge there is no telling what the ray meets)
      if (d < 0.9999999 && gap < 1.0 + 0.015 * b && nh != vec3(0.0)) {
        float front = smoothstep(0.02, 0.2, -dot(normalize(nh * 2.0 - 1.0), R));
        vec2 e = min(s, 1.0 - s);
        return vec4(texture(inputBuffer, s).rgb, front * smoothstep(0.0, 0.16, min(e.x, e.y)) * (1.0 - texture(waterMask, s).r));
      }
    }
    was = t;
    t *= 1.13;
  }
  return vec4(0.0);
}
#endif

vec3 unlitAt(vec2 p) { vec3 a = texture(waterMask, p).gba; return a * a; }
float fgLum(vec2 p) { return dot(unlitAt(p), vec3(0.2126, 0.7152, 0.0722)); }
${FACADE_RECT_GLSL}

vec2 facadeUv(vec3 p) {
  vec4 c = proj * vec4(p, 1.0);
  return c.xy / c.w * 0.5 + 0.5;
}

// Match atmosphere.wgsl. Check the wall plane before taking photo samples so a
// nearby roof, building corner or skyline cannot seed the glass classification.
float facadeReflectionMask(vec2 uv, vec3 p, vec3 n, vec3 up, vec3 albedo) {
  vec2 uH = facadeUv(p + cross(up, n) * 0.5) - uv;
  vec2 uV = facadeUv(p + up * 0.5) - uv;
  float rs = max(1.0, 1.0 / (texelSize.y * 720.0));
  float lH = length(uH / texelSize), lV = length(uV / texelSize);
  vec2 h = uH * (clamp(lH * 2.4, 1.5 * rs, 12.0 * rs) / max(lH, 1e-4));
  vec2 v = uV * (clamp(lV * 2.4, 1.5 * rs, 12.0 * rs) / max(lV, 1e-4));
  const vec3 luma = vec3(0.2126, 0.7152, 0.0722);
  float lum = dot(albedo, luma);
  vec3 colorSum = albedo;
  float lumSqSum = lum * lum;
  float support = 0.0, visible = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 probe = uv + (i < 2 ? h : v) * (i % 2 == 0 ? -1.0 : 1.0);
    if (any(lessThanEqual(probe, vec2(0.0))) || any(greaterThanEqual(probe, vec2(1.0)))) continue;
    visible += 1.0;
    float d = readDepth(probe);
    if (d >= 0.9999999) continue;
    float planeGap = abs(dot(viewAt(probe, d) - p, n));
    float w = 1.0 - smoothstep(0.25, 0.75, planeGap);
    // and facing the same way: tree canopies, roof clutter and building corners pass the
    // plane test now and then, but their normals scatter (park trees took glass, 2026-12-18)
    vec3 nP = texture(normalBuffer, probe).xyz;
    if (nP == vec3(0.0)) continue;
    nP = normalize(nP * 2.0 - 1.0);
    vec3 nPh = nP - up * dot(nP, up);
    // (loosely: a wall's own tile normals vary along its seams, and glass there must not break up)
    w *= smoothstep(0.55, 0.8, dot(nPh, n) / max(length(nPh), 1e-4)) * (1.0 - smoothstep(0.4, 0.6, abs(dot(nP, up))));
    vec3 a = unlitAt(probe);
    float l = dot(a, luma);
    support += w;
    colorSum += w * a;
    lumSqSum += w * l * l;
  }
  float wall = smoothstep(0.45, 0.95, support / max(visible, 2.0));
  if (wall <= 0.0) return 0.0;

  vec3 meanColor = colorSum / (1.0 + support);
  float mean = dot(meanColor, luma);
  float contrast = sqrt(max(lumSqSum / (1.0 + support) - mean * mean, 0.0)) / max(mean, 0.02);
  float blue = (meanColor.b - meanColor.r) / max(meanColor.b, 0.02);
  // a green neighbourhood is foliage, whatever its normals do
  if (meanColor.g > meanColor.r * 1.06 && meanColor.g > meanColor.b) return 0.0;
  // Distant curtain walls get a quiet, continuous reflection when their photo
  // is dark, cool and even. Once the individual windows resolve, use their edges.
  float closeUp = smoothstep(2.0, 3.5, min(lH, lV) / rs);
  // Up close a wall in shadow, lit by the blue sky, looks much like dark glass: stone
  // there passed (mottled blobs on a shaded LaSalle St wall, 2026-12-18). The glass
  // reads distinctly bluer than such stone, so close up the blue test is stricter.
  float curtain = 0.48 * smoothstep(mix(0.02, 0.1, closeUp), mix(0.18, 0.3, closeUp), blue) * (1.0 - smoothstep(0.13, 0.34, mean));
  curtain *= (1.0 - smoothstep(0.06, 0.21, contrast)) * (1.0 - smoothstep(0.025, 0.09, lum - mean));
  vec4 pane = facadeWindowRect(uv, texelSize, uH, uV, rs, true);
  // the curtain stays even across the wall unless its own frames are measured here
  // (dark glass towers broke into blotches where only the pane test passed)
  float frames = closeUp * smoothstep(0.0, 0.65, pane.y) * (1.0 - pane.x);
  return wall * max(curtain * mix(1.0, 0.35, frames), 0.9 * pane.x * smoothstep(0.0, 0.65, pane.y));
}

// Is there a building here? As the city lights decide it for the night windows (CityLights.ts):
// inside the mapped area only along streets, beyond it in proportion to how urban the area is.
// Without it every steep, dark-patched rock face (Monument Valley's buttes, canyon walls,
// cliffs) was taken for glass and reflected the sky (user 2026-12-14).
float builtUpAt(vec3 viewPos) {
  // no street map yet (loading, or the map service is down): glass as before, rather than none in cities
  if (mapRectM.w < 0.5) return 1.0;
  vec3 pM = camEnuM + viewToEnuM * viewPos;
  vec2 mu = pM.xy / (2.0 * mapRectM.z) + 0.5;
  bool inMap = mu.x > 0.0 && mu.x < 1.0 && mu.y > 0.0 && mu.y < 1.0;
  float uEdge = texture(groundMapM, clamp(mu, vec2(0.5 - 0.36), vec2(0.5 + 0.36))).g;
  float uLoc = inMap && length(pM.xy) < 2200.0 ? uEdge : max(uEdge, urbanFarM);
  float built = 0.0, mapped = 0.0;
  if (inMap) {
    built = clamp(texture(lightMapM, mu).a, 0.0, 1.0);
    mapped = 1.0 - smoothstep(minorRadiusM * 0.85, minorRadiusM, length(pM.xy));
  }
  float b = mix(smoothstep(0.12, 0.4, uLoc), built, mapped);
  if (inMap) b *= 1.0 - texture(bridgeMapM, mu).r;
  return b;
}

// Glass on building facades: the windows found in the facade photo (or the
// whole facade, for a glass curtain wall seen from afar) reflect the city and
// the sky by Fresnel, like the water does, and catch the sun.
vec3 glassFacade(vec3 inputColor, vec2 uv, float depth) {
  vec3 nRaw = texture(normalBuffer, uv).xyz;
  if (nRaw == vec3(0.0)) return inputColor;
  vec3 viewPos = viewAt(uv, depth);
  float dist = length(viewPos);
  vec3 V = viewPos / dist;
  vec3 upV = transpose(viewToEnu) * vec3(0.0, 0.0, 1.0);
  vec3 n = normalize(nRaw * 2.0 - 1.0);
  float vert = 1.0 - smoothstep(0.15, 0.3, abs(dot(n, upV)));
  if (vert < 0.01) return inputColor;
  // facades are vertical: drop the photogrammetry normal's tilt
  n = normalize(n - upV * dot(n, upV));
  float cosV = dot(n, -V);
  if (cosV < 0.02) return inputColor;
  vec3 albedo = unlitAt(uv);
  float known = 0.0, found = 0.0;
  #ifdef GLASS_MAP
  vec4 gm = texture(glassMap, uv);
  known = smoothstep(0.02, 0.3, gm.g) * (glassReach > 0.0 ? 1.0 - smoothstep(glassReach * 0.86, glassReach, dist) : 1.0);
  found = smoothstep(0.05, 0.95, gm.r / max(gm.g, 1e-4));
  if (known > 0.99 && found < 0.01) return inputColor;
  #endif
  if (known < 0.5 && albedo.g > albedo.r * 1.12 && albedo.g > albedo.b) return inputColor; // trees
  float built = builtUpAt(viewPos);
  if (built < 0.01) return inputColor;
  #ifdef GLASS_MAP
  // Too far off (or not looked at yet) to tell the windows: the whole wall gets the share of a mirror its
  // windows would add up to, more where the photo is dark. Even by nature, so it can't come out in blotches.
  float even = 0.0;
  if (known < 0.99) {
    float l = 0.0;
    for (int i = 0; i < 9; i++) l += fgLum(uv + vec2(float(i % 3) - 1.0, float(i / 3) - 1.0) * texelSize * 2.5);
    even = min(1.0, glassMix.z * mix(0.42, 0.1, smoothstep(0.03, 0.3, l / 9.0)));
  }
  float g = mix(even, found, known) * built * vert;
  if (glassShow > 0.5) return mix(inputColor, vec3(dot(inputColor, vec3(0.3333))) * mix(vec3(2.2, 1.4, 0.2), vec3(3.0, 0.15, 0.1), known), 0.6 * g);
  // the pane's own flat facing, not the bumpy photo mesh's
  if (known > 0.0 && dot(gm.ba, gm.ba) > 1e-8) {
    vec3 flatN = normalize(glassToView * vec3(gm.ba, 0.0));
    if (dot(flatN, n) > 0.6) n = normalize(mix(n, flatN, known));
    cosV = max(dot(n, -V), 0.02);
  }
  #else
  float g = facadeReflectionMask(uv, viewPos, n, upV, albedo) * built * vert;
  #endif
  if (g < 0.01) return inputColor;
  float F = 0.04 + 0.96 * pow(1.0 - cosV, 5.0);
  float Fr = glassK <= 1.0 ? F * glassK : mix(F, 1.0, glassK - 1.0);
  // one mirror ray (jittered rays sparkled on the photogrammetry's noisy normals)
  vec3 p0 = viewPos + n * 0.3;
  vec3 R = reflect(V, n);
  #ifdef GLASS_MAP
  vec3 refl = mirrorAround(p0, R);
  if (known > 0.01) { vec4 h = mirrorHit(p0, R, dist); refl = mix(refl, h.rgb, h.a * known); }
  #else
  vec3 hit;
  // a ray toward the street that meets nothing on screen: the dark ground
  vec3 refl = traceHit(p0, R, dist, hit) ? hit : (dot(R, upV) < 0.0 ? inputColor * 0.6 : skyToward(R, inputColor * 1.5));
  #endif
  refl *= glassMix.y;
  vec3 glint = vec3(0.0);
  vec3 L = sunView;
  if (dot(L, upV) > 0.0 && dot(n, L) > 0.0) {
    vec3 H = normalize(L - V);
    float nh = max(dot(n, H), 0.0);
    float a2 = 0.004;
    float dd = nh * nh * (a2 - 1.0) + 1.0;
    float D = a2 / (PI_ * dd * dd);
    float Fh = 0.04 + 0.96 * pow(1.0 - max(dot(H, L), 0.0), 5.0);
    float nl = max(dot(n, L), 0.0);
    glint = sunE * Fh * D * nl / (4.0 * cosV * max(nl, 0.05)) * sunVisible(viewPos, nl);
    glint = min(glint, vec3(2e4) * max(sunE.r, 1e-3)) * exp(-air * dist);
    #ifdef CLOUD_SHADOW
    glint *= cloudSunTransmittance(viewPos);
    #endif
  }
  // the photo already holds about the normal-incidence reflection: take that out
  #ifdef GLASS_MAP
  // (a dark pane keeps its colour: in shade the sum would take out more than there is)
  vec3 body = max(inputColor - 0.04 * refl, 0.4 * inputColor) / 0.96;
  #else
  vec3 body = max(inputColor - 0.04 * refl, vec3(0.0)) / 0.96;
  #endif
  vec3 glass = body * (1.0 - Fr) + refl * Fr + glint * min(glassK, 1.0) * glassMix.x;
  return mix(inputColor, glass, g);
}

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  outputColor = inputColor;
  if (depth >= 0.9999999) return;
  float m = texture(waterMask, uv).r * strength;
  if (m < 0.01) {
    if (glassK > 0.0) outputColor.rgb = glassFacade(inputColor.rgb, uv, depth);
    return;
  }
  vec3 viewPos = viewAt(uv, depth);
  float dist = length(viewPos);
  vec3 V = viewPos / dist;
  vec3 pE = camEnu + viewToEnu * viewPos;
  mat3 enuToView = transpose(viewToEnu);
  vec3 upV = enuToView * vec3(0.0, 0.0, 1.0);
  // A level blue patch alone could be a roof. Look for the same surface
  // extending across the scene at the same elevation, including at shores.
  // (Far out the map's sea has steps of a few metres, and may.)
  float support = 0.0;
  for (int i = 0; i < 8; ++i) {
    float angle = float(i) * 0.78539816;
    vec3 expected = viewPos + enuToView * vec3(cos(angle), sin(angle), 0.0) * 48.0;
    vec4 clip = proj * vec4(expected, 1.0);
    if (clip.w <= 0.0) continue;
    vec2 probe = clip.xy / clip.w * 0.5 + 0.5;
    // Close views can fill the screen with water. Test the visible part
    // of the baseline by clipping along the projected line to the border.
    vec2 delta = probe - uv;
    vec2 edge = mix(uv, 1.0 - uv, step(vec2(0.0), delta));
    vec2 limit = edge / max(abs(delta), vec2(1e-6));
    probe = uv + delta * min(1.0, 0.98 * min(limit.x, limit.y));
    float z = readDepth(probe);
    if (z >= 0.9999999) continue;
    vec3 separation = viewAt(probe, z) - viewPos;
    float level = 1.0 - smoothstep(0.6, 2.0, abs(dot(separation, upV)) / (1.0 + dist * 0.001));
    support += level * texture(waterMask, probe).r * smoothstep(1.0, 6.0, length(separation));
  }
  m *= smoothstep(1.0, 2.8, support);
  if (m < 0.01) return;
  float cosI = max(dot(upV, -V), 0.05);

  // --- waves: wind-driven, deep-water dispersion, fixed in the world -------------
  // Peak wavelength of a fetch-limited sea grows with wind; the slope budget
  // follows Cox & Munk (sigma^2 ≈ 0.003 + 0.00512 U). Waves shorter than a few
  // pixels are not drawn but widen the glint instead (their slope variance).
  //
  // Each kind of water builds different waves: wind raises them over the
  // fetch (open water it blows across), so a pond only ripples, a river has
  // short chop, a harbour is sheltered, a big lake gets a steep short wind sea
  // and the ocean adds long swell rolling in from far away.
  vec4 kindW = vec4(0.0);
  if (mapRectM.w > 0.5) {
    vec3 pM = camEnuM + viewToEnuM * viewPos;
    vec2 mu = pM.xy / (2.0 * mapRectM.z) + 0.5;
    // past the map the same water goes on (no seam in the waves), turning to open water further out
    kindW = texture(waterMap, clamp(mu, 0.001, 0.999)) * (1.0 - smoothstep(1.0, 3.0, max(abs(mu.x - 0.5), abs(mu.y - 0.5)) * 2.0));
  }
  float wRiver = kindW.g, wStill = kindW.b, wHarb = kindW.a;
  float wOpen = max(0.0, 1.0 - wRiver - wStill - wHarb);
  float lpMax = wRiver * 3.5 + wStill * 1.0 + wHarb * 5.0 + wOpen * mix(16.0, 60.0, ocean);
  float sigK = wRiver * 0.55 + wStill * 0.2 + wHarb * 0.6 + wOpen * mix(1.1, 1.0, ocean);
  float lp = clamp(min(0.35 * waveWind * waveWind, lpMax), 0.5, 60.0) * mix(0.6, 1.0, min(waveTall, 1.0)) * (1.0 + 0.25 * max(waveTall - 1.0, 0.0));
  float sigma2 = (0.003 + 0.00512 * windSpeed) * waveHeight * waveHeight * sigK;
  const int NW = 24;
// each wave's length factor, direction and phase: fixed numbers, because hashing them with
// sin() gave the viewport and the render engine different seas
const float WAVE_LEN[24] = float[24](0.85000, 1.13363, 0.87643, 1.12612, 0.85242, 0.89421, 1.02773, 1.08800, 1.05241, 0.85722, 0.87700, 0.85102, 1.05270, 1.11782, 0.93150, 1.10518, 1.06636, 0.85959, 1.11134, 1.02639, 1.02176, 1.04957, 1.05435, 0.97165);
const float WAVE_ANG[24] = float[24](-0.23425, 0.79207, 0.02797, -0.55063, 0.42387, -0.08921, -0.94589, 0.14223, -0.34453, 0.64253, -0.00269, -0.69319, 0.30471, -0.17353, 0.88957, 0.06461, -0.46815, 0.50381, -0.04729, -0.84630, 0.19944, -0.27470, 0.73372, 0.01103);
const float WAVE_PH[24] = float[24](0.00000, 4.43424, 5.34110, 3.76211, 4.17471, 2.25045, 5.84238, 3.14839, 3.30327, 0.50452, 1.76230, 4.80314, 3.21271, 1.62090, 5.98418, 0.83692, 4.27810, 2.28560, 3.74966, 1.50769, 3.50431, 2.37051, 2.18384, 0.18243);
  float amp = sqrt(2.0 * sigma2 / float(NW));
  // the pixel's footprint on the water: dist * pxAngle across the line of
  // sight, stretched by 1/cosI along it. A wave is limited by the footprint
  // along its own direction of travel, so waves running across the view
  // stay drawn far further out than waves running toward the camera.
  float foot0 = dist * pxAngle;
  vec3 vE = viewToEnu * V;
  vec2 vh = length(vE.xy) > 1e-4 ? normalize(vE.xy) : vec2(1.0, 0.0);
  float invCos2 = 1.0 / (cosI * cosI);
  // slow, world-fixed patchiness: gusts and slicks, so the sum never tiles
  vec2 g = pE.xy / (lp * 9.0) + vec2(time * 0.013, -time * 0.009);
  float gust = 0.65 + 0.7 * (0.5 + 0.25 * (sin(g.x * 1.7 + sin(g.y * 1.3)) + sin(g.y * 2.1 - g.x * 0.9 + 1.7)));
  // bend the wavefronts a little (a few metres over tens of metres): real
  // crests are never straight lines, and straight ones beat into rings
  vec2 warp = vec2(vnoise(pE.xy / (lp * 2.3)), vnoise(pE.xy / (lp * 2.1) + 17.0)) * lp * 0.35;
  vec2 pw = pE.xy + warp;
  vec2 slope = vec2(0.0);
  float unresolved = 0.0;
  // ocean swell: long-crested waves (~60-140 m) from a distant storm, at an
  // angle to the local wind, under the wind sea
  float sw = ocean * wOpen * min(waveHeight, 2.0);
  if (sw > 0.0) {
    for (int j = 0; j < 3; j++) {
      float fj = float(j);
      vec3 way = waveWay(fj + 24.0);
      vec2 sd = normalize(way.xy + vec2(-way.y, way.x) * 0.45);
      float lambda = 140.0 * pow(0.68, fj);
      float k = 2.0 * PI_ / lambda;
      float w = sqrt(9.81 * k);
      float ang = (fj - 1.0) * 0.12;
      vec2 d = vec2(sd.x * cos(ang) - sd.y * sin(ang), sd.x * sin(ang) + sd.y * cos(ang));
      float cd = dot(d, vh);
      float foot = foot0 * sqrt(cd * cd * invCos2 + 1.0 - cd * cd);
      float vis = (1.0 - smoothstep(0.1, 0.2, foot / lambda)) * way.z;
      float a = 0.045 * sw * (1.0 - 0.22 * fj);
      slope += d * a * cos(k * dot(d, pE.xy + warp * 0.3) - w * time + fj * 2.1) * vis;
      unresolved += a * a * 0.5 * (1.0 - vis);
    }
  }
  vec2 chop = vec2(0.0);
  float drawn = 0.0, all = 0.0;
  for (int i = 0; i < NW; i++) {
    float fi = float(i);
    float lambda = lp * pow(0.84, fi) * WAVE_LEN[i];
    float k = 2.0 * PI_ / lambda;
    float w = sqrt(9.81 * k);
    // mostly downwind, short waves spread wider
    float spread = mix(0.8, 1.6, fi / float(NW - 1));
    float ang = WAVE_ANG[i] * spread;
    vec3 way = waveWay(fi);
    vec2 d = vec2(way.x * cos(ang) - way.y * sin(ang), way.x * sin(ang) + way.y * cos(ang));
    float ph = WAVE_PH[i];
    // a wave is drawn only if it spans >= ~5 pixels along its direction of
    // travel; finer ones would alias
    float cd = dot(d, vh);
    float foot = foot0 * sqrt(cd * cd * invCos2 + 1.0 - cd * cd);
    float vis = (1.0 - smoothstep(0.1, 0.2, foot / lambda)) * way.z;
    float a = amp * gust * mix(0.6, 1.3, fract(fi * 0.618 + 0.3));
    chop += d * a * cos(k * dot(d, pw) - w * time + ph) * vis;
    drawn += a * a * 0.5 * vis;
    all += a * a * 0.5;
  }
  // Far out only the few longest waves are still wide enough to draw, and a handful of
  // waves alone reads as straight bars across the water. The drawn sea fades out with its
  // share of the whole, and what it loses widens the reflections and the glint instead.
  float seen = smoothstep(0.1, 0.55, drawn / max(all, 1e-9));
  slope += chop * seen;
  unresolved += all - drawn * seen;
  vec3 nE = normalize(vec3(-slope, 1.0));
  vec3 n = normalize(enuToView * nE);
  // never let a wave face away from the viewer
  if (dot(n, -V) < 0.02) n = normalize(n + upV * (0.02 - dot(n, -V)) * 2.0);

  float cosV = max(dot(n, -V), 1e-3);
  float F = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);

  // --- reflection: glossy, from the waves too small to draw -----------------------
  // Each pixel of water holds many tiny facets whose slopes scatter around the
  // drawn normal (Gaussian, the unresolved slope variance split over the two
  // horizontal axes). The reflection is the average of what the rays off those
  // facets see. Sample that distribution with a few rays: radius by inverse
  // Gaussian, stratified so some stay near the mirror direction, tilting the
  // normal across the water surface (not an arbitrary frame) so the spread
  // stretches reflections vertically into streaks as on real water. Each ray
  // meets a bridge, hill or building on screen (short trace), else the sky.
  float sgA = sqrt(0.5 * unresolved + 0.0002);
  // The same even spread of facets in every pixel. Drawn at random per pixel they left a grain
  // that stayed put on the screen while the camera moved.
  vec3 eV = enuToView * vec3(1.0, 0.0, 0.0);
  vec3 nV = enuToView * vec3(0.0, 1.0, 0.0);
  vec3 p0 = viewPos + upV * 0.3;
  vec3 refl = vec3(0.0);
  float seenW = 0.0;
  for (int j = 0; j < waterRays; j++) {
    float a = float(j) * 2.39996323; // golden angle, and an even share of the distribution each
    float u = (float(j) + 0.5) / float(waterRays);
    float rad = sgA * sqrt(-2.0 * log(max(1.0 - u, 1e-4)));
    vec3 nj = normalize(n - (eV * cos(a) + nV * sin(a)) * rad);
    vec3 Rj = reflect(V, nj);
    if (dot(Rj, upV) < 0.0) Rj = reflect(Rj, upV);
    vec3 hit;
    // a facet counts by how much of it the camera sees: at grazing angles mostly those tilted this way
    float wj = max(dot(nj, -V), 0.0) + 1e-3;
    refl += wj * (traceHit(p0, Rj, dist, hit) ? hit : skyToward(Rj, inputColor.rgb * 1.5));
    seenW += wj;
  }
  refl /= seenW;

  // --- sun glint (GGX) ------------------------------------------------------------
  vec3 L = sunView;
  vec3 glint = vec3(0.0);
  if (dot(L, upV) > 0.0) {
    vec3 H = normalize(L - V);
    float nh = max(dot(n, H), 0.0);
    // Cox-Munk: the glitter is a distribution of tiny facets; keep a floor
    // of that roughness even where waves are drawn, or the drawn crests turn
    // into bright contour lines
    float a2 = clamp(2.0 * unresolved + 0.25 * sigma2, 0.003, 0.25);
    float dd = nh * nh * (a2 - 1.0) + 1.0;
    float D = a2 / (PI_ * dd * dd);
    float Fh = 0.02 + 0.98 * pow(1.0 - max(dot(H, L), 0.0), 5.0);
    float nl = max(dot(n, L), 0.0);
    // (waves hide each other at a low angle, Smith: without that the sun's glint grew without end towards the horizon)
    glint = sunE * Fh * D * nl * 0.5 / ((cosV + sqrt(a2 + (1.0 - a2) * cosV * cosV)) * max(nl, 0.05)) * sunVisible(viewPos, dot(upV, L));
    glint = min(glint, vec3(6e4) * max(sunE.r, 1e-3));
    // the haze in front of it: without it far lakes were white slabs brighter than the sky
    glint *= exp(-air * dist);
    #ifdef CLOUD_SHADOW
    glint *= cloudSunTransmittance(viewPos);
    #endif
  }

  // The map's water was photographed from nearly straight above, where water
  // already reflects ~2% of the sky: the photo is body colour (light from
  // below the surface) plus that reflection. Take the reflection back out,
  // then add the reflection for this view angle, so steep views keep the
  // photo's colour and grazing ones turn to sky, as real water does.
  vec3 body = max(inputColor.rgb - 0.02 * refl, vec3(0.0)) / 0.98;
  // reflectivity: 0 none, 1 physical (Fresnel), 2 a perfect mirror; the sun
  // glint scales with it
  float Fr = reflectK <= 1.0 ? F * reflectK : mix(F, 1.0, reflectK - 1.0);
  vec3 water = body * (1.0 - Fr) + refl * Fr + glint * reflectK;
  outputColor.rgb = mix(inputColor.rgb, water, m);
}`

const _rot = new Matrix3()
const _camRot = new Matrix3()
const _o = new Vector3()

export interface CloudShadowSource {
  shadow: { map: Texture; cascadeCount: number; intervals: Vector2[]; matrices: Matrix4[]; far: number; topHeight: number }
  bottomRadius: number
  worldToECEF: Matrix4
  altitudeCorrection: Vector3
  sunDirection: Vector3
}

export class WaterEffect extends Effect {
  private setCascades(want: string | null): void {
    if (want === (this.defines.get('CLOUD_CASCADES') ?? null)) return
    if (want == null) { this.defines.delete('CLOUD_SHADOW'); this.defines.delete('CLOUD_CASCADES') } else { this.defines.set('CLOUD_SHADOW', '1'); this.defines.set('CLOUD_CASCADES', want) }
    this.setChanged()
  }

  /** as in Fast mode, without the clouds' shadows, until the returned function is called */
  withoutClouds(): () => void {
    const has = this.defines.get('CLOUD_CASCADES') ?? null
    this.setCascades(null)
    return () => this.setCascades(has)
  }

  private syncClouds(c: CloudShadowSource | null, cam: Camera): void {
    this.setCascades(c != null ? String(c.shadow.cascadeCount) : null)
    if (c == null) return
    this.set('cloudShadow', c.shadow.map)
    this.set('cloudIntervals', c.shadow.intervals)
    this.set('cloudMatrices', c.shadow.matrices)
    this.set('cloudFar', c.shadow.far)
    this.set('cloudTop', c.bottomRadius + c.shadow.topHeight)
    this.u<Matrix4>('cloudWorldToECEF').copy(c.worldToECEF)
    this.u<Vector3>('cloudAltCorr').copy(c.altitudeCorrection)
    this.u<Vector3>('cloudSun').copy(c.sunDirection)
    this.u<Matrix4>('cloudViewToWorld').copy(cam.matrixWorld)
  }

  constructor() {
    super('WaterEffect', waterFrag, {
      blendFunction: BlendFunction.SET,
      attributes: EffectAttribute.DEPTH,
      uniforms: new Map<string, Uniform>([
        ['waterMask', new Uniform(null)],
        ['proj', new Uniform(new Matrix4())],
        ['projInv', new Uniform(new Matrix4())],
        ['viewToEnu', new Uniform(new Matrix3())],
        ['camEnu', new Uniform(new Vector3())],
        ['sunView', new Uniform(new Vector3(0, 1, 0))],
        ['sunE', new Uniform(new Vector3())],
        ['time', new Uniform(0)],
        ['windDir', new Uniform(new Vector2(1, 0))],
        ['windSpeed', new Uniform(5)],
        ['waveHeight', new Uniform(1)],
        ['waveWind', new Uniform(5)],
        ['waveTall', new Uniform(1)],
        ['waveTurn', new Uniform(-1)],
        ['reflectK', new Uniform(1)],
        ['pxAngle', new Uniform(0.001)],
        ['strength', new Uniform(1)],
        ['waterRays', new Uniform(16)],
        ['shadowOn', new Uniform(0)],
        ['dclShadow', new Uniform(null)],
        ['dclShadowView0', new Uniform(new Matrix4())],
        ['dclShadowView1', new Uniform(new Matrix4())],
        ['dclShadowRadius', new Uniform(new Vector2(1, 1))],
        ['dclShadowShift', new Uniform(new Vector4())],
        ['dclShadowTexel', new Uniform(1 / 2048)],
        ['waterMap', new Uniform(null)],
        ['viewToEnuM', new Uniform(new Matrix3())],
        ['camEnuM', new Uniform(new Vector3())],
        ['mapRectM', new Uniform(new Vector4())],
        ['ocean', new Uniform(0)],
        ['lightMapM', new Uniform(null)],
        ['groundMapM', new Uniform(null)],
        ['bridgeMapM', new Uniform(null)],
        ['minorRadiusM', new Uniform(1000)],
        ['urbanFarM', new Uniform(0)],
        ['normalBuffer', new Uniform(null)],
        ['glassK', new Uniform(1)],
        ['air', new Uniform(0)],
        ['glassMix', new Uniform(new Vector3(1, 1, 1))],
        ['glassMap', new Uniform(null)],
        ['glassReach', new Uniform(0)],
        ['glassShow', new Uniform(0)],
        ['glassSky', new Uniform(null)],
        ['glassToView', new Uniform(new Matrix3())],
        ['glassGain', new Uniform(1)],
        ['cloudShadow', new Uniform(null)],
        ['cloudIntervals', new Uniform([])],
        ['cloudMatrices', new Uniform([])],
        ['cloudFar', new Uniform(0)],
        ['cloudTop', new Uniform(0)],
        ['cloudWorldToECEF', new Uniform(new Matrix4())],
        ['cloudAltCorr', new Uniform(new Vector3())],
        ['cloudSun', new Uniform(new Vector3(0, 0, 1))],
        ['cloudViewToWorld', new Uniform(new Matrix4())],
      ]),
    })
  }

  private u<T>(name: string): T { return this.uniforms.get(name)!.value as T }
  private set(name: string, v: unknown): void { this.uniforms.get(name)!.value = v }

  sync(o: {
    camera: Camera & { projectionMatrix: Matrix4; projectionMatrixInverse: Matrix4; fov?: number }
    height: number; mask: Texture; time: number; wind: number; strength: number
    /** reflected rays per pixel of water: few show as repeated outlines, many cost time */
    rays?: number
    waveHeight: number; waveDirDeg: number; reflect?: number
    /** the strongest wind and largest wave height of the whole shot, and whether the direction has keyframes */
    windMost: number; waveMost: number; turning: boolean
    /** building glass: view-space normals and reflectivity (0 off) */
    normalBuffer?: Texture | null; glass?: number
    /** the window model's glass on screen (src/glass/glassMarks.ts), and whether to show it */
    glassMap?: { map: Texture; sky: Texture; toView: Matrix3; reach: number; gain: number } | null; glassShow?: boolean; glassMix?: [number, number, number]
    /** how fast light is lost to the air (1/m) */
    air?: number
    sunWorld: Vector3; sunE: { r: number; g: number; b: number }
    shadow: { [k: string]: Uniform } | null
    /** mapped water by kind, in the street map frame (uniform values shared with the city lights) */
    map?: {
      waterMap: Texture; viewToEnu: Matrix3; camEnu: Vector3; mapRect: Vector4; ocean: boolean
      /** where there are buildings, as the city lights have it (glass only goes there) */
      lightMap?: Texture | null; groundMap?: Texture | null; bridgeMap?: Texture | null; minorRadius?: number; urbanFar?: number
    }
    /** the clouds' shadow maps and frame as the aerial perspective has them (null: no clouds) */
    clouds?: CloudShadowSource | null
  }): void {
    const cam = o.camera
    this.syncClouds(o.clouds ?? null, cam)
    if (o.map != null) {
      this.set('waterMap', o.map.waterMap)
      this.u<Matrix3>('viewToEnuM').copy(o.map.viewToEnu)
      this.u<Vector3>('camEnuM').copy(o.map.camEnu)
      this.u<Vector4>('mapRectM').copy(o.map.mapRect)
      this.set('ocean', o.map.ocean ? 1 : 0)
      this.set('lightMapM', o.map.lightMap ?? null)
      this.set('groundMapM', o.map.groundMap ?? null)
      this.set('bridgeMapM', o.map.bridgeMap ?? null)
      this.set('minorRadiusM', o.map.minorRadius ?? 1000)
      this.set('urbanFarM', o.map.urbanFar ?? 0)
    } else this.u<Vector4>('mapRectM').set(0, 0, 1, 0)
    this.set('waterMask', o.mask)
    this.u<Matrix4>('proj').copy(cam.projectionMatrix)
    this.u<Matrix4>('projInv').copy(cam.projectionMatrixInverse)
    // ENU anchored to a fixed 0.1° cell (not the camera), so waves stay put
    // in the world while the camera moves; float32 holds mm over a few km
    const pos = _o.setFromMatrixPosition(cam.matrixWorld)
    const len = pos.length()
    const lat = Math.asin(pos.z / len) * 180 / Math.PI
    const lon = Math.atan2(pos.y, pos.x) * 180 / Math.PI
    const origin = geoToECEF(Math.round(lon * 10) / 10, Math.round(lat * 10) / 10, 0)
    const { east, north, up } = enu(origin)
    _rot.set(east.x, east.y, east.z, north.x, north.y, north.z, up.x, up.y, up.z) // world -> ENU
    _camRot.setFromMatrix4(cam.matrixWorld)
    this.u<Matrix3>('viewToEnu').copy(_rot).multiply(_camRot)
    this.u<Vector3>('camEnu').copy(pos).sub(origin).applyMatrix3(_rot)
    this.u<Vector3>('sunView').copy(o.sunWorld).transformDirection(cam.matrixWorldInverse)
    this.u<Vector3>('sunE').set(o.sunE.r, o.sunE.g, o.sunE.b)
    this.set('time', o.time)
    // waves run toward waveDirDeg (compass: 90 = toward east, the clouds' drift); 2–16 m/s wind
    const dir = o.waveDirDeg * Math.PI / 180
    this.u<Vector2>('windDir').set(Math.sin(dir), Math.cos(dir))
    this.set('windSpeed', 2 + o.wind * 14)
    this.set('waveHeight', Math.max(0, o.waveHeight))
    this.set('waveWind', 2 + o.windMost * 14)
    this.set('waveTall', Math.max(0, o.waveMost))
    this.set('waveTurn', o.turning ? ((dir % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) : -1)
    this.set('reflectK', Math.max(0, o.reflect ?? 1))
    this.set('normalBuffer', o.normalBuffer ?? null)
    this.set('glassK', o.normalBuffer != null ? Math.max(0, o.glass ?? 1) : 0)
    if ((o.glassMap != null) !== this.defines.has('GLASS_MAP')) {
      if (o.glassMap != null) this.defines.set('GLASS_MAP', '1'); else this.defines.delete('GLASS_MAP')
      this.setChanged()
    }
    this.set('glassMap', o.glassMap?.map ?? null)
    this.set('glassReach', o.glassMap?.reach ?? 0)
    this.set('glassSky', o.glassMap?.sky ?? null)
    if (o.glassMap != null) this.set('glassToView', o.glassMap.toView)
    this.set('glassGain', o.glassMap?.gain ?? 1)
    this.uniforms.get('air')!.value = o.air ?? 0
    this.u<Vector3>('glassMix').set(...(o.glassMix ?? [1, 1, 1]))
    this.set('glassShow', o.glassShow === true ? 1 : 0)
    const fov = (cam.fov ?? 50) * Math.PI / 180
    this.set('pxAngle', 2 * Math.tan(fov / 2) / Math.max(1, o.height))
    this.set('strength', o.strength)
    this.set('waterRays', o.rays ?? 16)
    const sh = o.shadow
    this.set('shadowOn', sh != null ? (sh.dclShadowOn.value as number) : 0)
    if (sh != null) {
      this.set('dclShadow', sh.dclShadow.value)
      this.u<Matrix4>('dclShadowView0').copy(sh.dclShadowView0.value as Matrix4)
      this.u<Matrix4>('dclShadowView1').copy(sh.dclShadowView1.value as Matrix4)
      this.u<Vector2>('dclShadowRadius').copy(sh.dclShadowRadius.value as Vector2)
      this.u<Vector4>('dclShadowShift').copy(sh.dclShadowShift.value as Vector4)
      this.set('dclShadowTexel', sh.dclShadowTexel.value)
    }
  }
}
