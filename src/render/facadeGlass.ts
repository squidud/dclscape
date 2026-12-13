// Windows and glass found in the 3D tiles' own facade photos (screen space).
//
// The photogrammetry textures show a tower's window grid: glass panes darker
// than the frames and spandrels around them, at least where a texel is a
// fraction of a window. A pixel is a window where it is darker than its
// surroundings about one window away, and the facade "resolves" windows where
// that neighbourhood has real contrast and a pixel covers well under a window.
// Further away (or on blurry textures) only the facade as a whole is judged:
// dark, neutral-to-blue facades are taken as glass curtain walls.
//
// The including shader defines `float fgLum(vec2 uv)`: the unlit tile
// luminance at a screen position.

export const FACADE_GLSL = /* glsl */ `
// x: window here (0-1), y: the facade resolves windows (0-1), z: the facade is glass (0-1)
vec3 facadeWindows(vec2 uv, float footM, vec2 texel, vec3 albedo) {
  float lum = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
  // about one window and its frame away on the wall
  float rPx = clamp(1.6 / max(footM, 1e-3), 1.5, 10.0);
  float s = lum, s2 = lum * lum;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.78539816;
    float v = fgLum(uv + vec2(cos(a), sin(a)) * rPx * texel);
    s += v; s2 += v * v;
  }
  float mean = s / 9.0;
  float sd = sqrt(max(s2 / 9.0 - mean * mean, 0.0));
  float rel = (mean - lum) / max(mean, 0.02);
  float win = smoothstep(0.04, 0.2, rel);
  float resolvable = smoothstep(0.05, 0.14, sd / max(mean, 0.02)) * (1.0 - smoothstep(0.45, 0.9, footM));
  float blue = (albedo.b - albedo.r) / max(albedo.b, 0.02);
  float glassy = (1.0 - smoothstep(0.16, 0.42, mean)) * (0.55 + 0.45 * smoothstep(-0.05, 0.15, blue));
  return vec3(win, resolvable, glassy);
}
`

// Whole windows, for lights: from a pixel inside a dark pane, march outward along the
// wall (both ways horizontally and vertically, in the facade photo) to the pane's
// edges. Dark runs of a window's size are windows; their centre (in metres on the
// wall, from this pixel) lets the caller decide lit/unlit once per window, so a pane
// is never half lit by a grid line crossing it, and speckle or shadow strips (runs
// too small or too large) are not taken for windows.
//
// The including shader defines `fgLum(uv)` and `vec2 enuToUv(vec3 pEnu)`.
export const FACADE_RECT_GLSL = /* glsl */ `
// x: inside a window pane (0-1), y: confidence the photo's windows were measured here (0-1),
// zw: that window's centre from this pixel, metres along the wall tangent and up
vec4 facadeWindowRect(vec2 uv, vec2 texel, vec3 pE, vec3 nE, float lum) {
  vec3 nh = normalize(vec3(nE.xy, 0.0) + vec3(1e-5, 0.0, 0.0));
  vec3 t = vec3(-nh.y, nh.x, 0.0);
  vec2 uH = enuToUv(pE + t * 0.5) - uv, uV = enuToUv(pE + vec3(0.0, 0.0, 0.5)) - uv;
  float lH = length(uH / texel), lV = length(uV / texel); // pixels per half metre
  // a window must span several pixels to be measured (smaller ones: the drawn grid is cleaner)
  float conf = smoothstep(2.0, 3.5, min(lH, lV));
  if (conf <= 0.0) return vec4(0.0);
  // the frames and spandrels around: 8 taps about 1.6 m away on the wall
  vec2 eH = uH / texel * 3.2, eV = uV / texel * 3.2; // 1.6 m, in pixels
  float s = lum, s2 = lum * lum;
  for (int i = 0; i < 8; i++) {
    float an = float(i) * 0.78539816;
    float v = fgLum(uv + (eH * cos(an) + eV * sin(an)) * texel);
    s += v; s2 += v * v;
  }
  float mean = s / 9.0;
  float sd = sqrt(max(s2 / 9.0 - mean * mean, 0.0));
  conf *= smoothstep(0.05, 0.14, sd / max(mean, 0.02));
  if (conf <= 0.0) return vec4(0.0);
  // steps of 1/8 m (at least a pixel): 24 steps reach 3 m each way
  float kH = max(1.0, lH * 0.25), kV = max(1.0, lV * 0.25);
  vec2 sH = uH / lH * kH, sV = uV / lV * kV;
  float mH = 0.5 * kH / lH, mV = 0.5 * kV / lV; // metres per step
  float thr = mean * 0.86;
  float inPane = 1.0 - smoothstep(thr * 0.9, thr, lum);
  // close small holes (reflections in the glass): dark on both sides, or above and below
  if (inPane < 1.0) {
    bool l = fgLum(uv - sH) < thr, r = fgLum(uv + sH) < thr, dn = fgLum(uv - sV) < thr, up = fgLum(uv + sV) < thr;
    if ((l && r) || (dn && up)) inPane = 1.0;
    // the pane's own dark edge (just over the threshold, next to the pane): glass too,
    // or every lit window gets a black rim
    else if ((l || r || dn || up) && lum < mean * 0.98) inPane = max(inPane, smoothstep(mean * 0.98, mean * 0.9, lum));
  }
  if (inPane <= 0.0) return vec4(0.0, conf, 0.0, 0.0);
  float a = 0.0, b = 0.0, c = 0.0, d = 0.0;
  bool oa = true, ob = true, oc = true, od = true;
  for (int i = 1; i <= 24; i++) {
    float f = float(i);
    if (oa) { if (fgLum(uv - sH * f) < thr) a = f; else oa = false; }
    if (ob) { if (fgLum(uv + sH * f) < thr) b = f; else ob = false; }
    if (oc) { if (fgLum(uv - sV * f) < thr) c = f; else oc = false; }
    if (od) { if (fgLum(uv + sV * f) < thr) d = f; else od = false; }
  }
  float w = (a + b + 1.0) * mH, h = (c + d + 1.0) * mV;
  // a pane is 0.6-3.4 m tall and at least 0.35 m wide; wider than 6 m (or running
  // off the march) is a ribbon window: lit by bay along it, its centre unknown
  bool tallOk = h >= 0.6 && h <= 3.4 && !(oc || od) && (c + d + 1.0) * kV >= 3.0;
  bool wideOk = w >= 0.35 && (a + b + 1.0) * kH >= 3.0;
  bool ribbon = oa || ob || w > 6.0;
  if (!tallOk || !wideOk) return vec4(0.0, 0.0, 0.0, 0.0); // not a window: leave it to the drawn grid
  return vec4(inPane, conf, ribbon ? 0.0 : (b - a) * 0.5 * mH, (d - c) * 0.5 * mV);
}
`
