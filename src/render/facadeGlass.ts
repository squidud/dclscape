// Whole windows, for lights and reflections: from a pixel inside a dark pane, march outward along the
// wall (both ways horizontally and vertically, in the facade photo) to the pane's
// edges. Dark runs of a window's size are windows; their centre (in metres on the
// wall, from this pixel) lets the caller decide lit/unlit once per window, so a pane
// is never half lit by a grid line crossing it, and speckle or shadow strips (runs
// too small or too large) are not taken for windows.
//
// The including shader defines `fgLum(uv)` and projects a half metre along each facade axis.
export const FACADE_RECT_GLSL = /* glsl */ `
// x: inside a window pane (0-1), y: confidence the photo's windows were measured here (0-1),
// zw: that window's centre from this pixel, metres along the wall tangent and up
// the photo over one reference pixel, v screen pixels across
float fgLumV(vec2 p, float v, vec2 texel) {
  if (v < 1.5) return fgLum(p);
  if (v < 2.5) {
    vec2 o = 0.25 * v * texel;
    return 0.25 * (fgLum(p + o) + fgLum(p - o) + fgLum(p + vec2(o.x, -o.y)) + fgLum(p + vec2(-o.x, o.y)));
  }
  vec2 o = texel * (v / 3.0);
  float a = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) a += fgLum(p + vec2(float(x), float(y)) * o);
  return a / 9.0;
}
// rs: this frame's height over the reference 720 px (at least 1). Measured as if the frame
// were that size: whether a facade is measured, and what the photo looks like to it, are
// then the same in the viewport and in a 4K render (at 4K every facade passed the size
// test, and pixel by pixel the photo's grain broke the panes into ragged blobs)
vec4 facadeWindowRect(vec2 uv, vec2 texel, vec2 uH, vec2 uV, float rs, bool reflection) {
  float lH = length(uH / texel), lV = length(uV / texel); // pixels per half metre
  // a window must span several (reference) pixels to be measured (smaller: the drawn grid is cleaner)
  float conf = smoothstep(2.0, 3.5, min(lH, lV) / rs);
  if (conf <= 0.0) return vec4(0.0);
  // steps of 1/8 m (at least a reference pixel): 24 steps reach 3 m each way
  float kH = max(rs, lH * 0.25), kV = max(rs, lV * 0.25);
  vec2 sH = uH / lH * kH, sV = uV / lV * kV;
  float mH = 0.5 * kH / lH, mV = 0.5 * kV / lV; // metres per step
  float v = rs; // the photo is read over one reference pixel
  float lum = fgLumV(uv, v, texel);
  // the frames and spandrels around: 8 taps about 1.6 m away on the wall
  vec2 eH = uH / texel * 3.2, eV = uV / texel * 3.2; // 1.6 m, in pixels
  float s = lum, s2 = lum * lum;
  for (int i = 0; i < 8; i++) {
    float an = float(i) * 0.78539816;
    float sampleLum = fgLumV(uv + (eH * cos(an) + eV * sin(an)) * texel, v, texel);
    s += sampleLum; s2 += sampleLum * sampleLum;
  }
  float mean = s / 9.0;
  float sd = sqrt(max(s2 / 9.0 - mean * mean, 0.0));
  conf *= smoothstep(0.05, 0.14, sd / max(mean, 0.02));
  if (conf <= 0.0) return vec4(0.0);
  float thr = mean * 0.86;
  float inPane = 1.0 - smoothstep(thr * 0.9, thr, lum);
  // close small holes (reflections in the glass): dark on both sides, or above and below
  if (inPane < 1.0) {
    bool l = fgLumV(uv - sH, v, texel) < thr, r = fgLumV(uv + sH, v, texel) < thr, dn = fgLumV(uv - sV, v, texel) < thr, up = fgLumV(uv + sV, v, texel) < thr;
    // A bright seam separating two panes has dark pixels across it on only one axis.
    if (reflection ? (l && r && dn && up) : ((l && r) || (dn && up))) inPane = 1.0;
    // the pane's own dark edge (just over the threshold, next to the pane): glass too,
    // or every lit window gets a black rim
    else if (!reflection && (l || r || dn || up) && lum < mean * 0.98) inPane = max(inPane, 1.0 - smoothstep(mean * 0.9, mean * 0.98, lum));
  }
  if (inPane <= 0.0) return vec4(0.0, conf, 0.0, 0.0);
  float a = 0.0, b = 0.0, c = 0.0, d = 0.0;
  bool oa = true, ob = true, oc = true, od = true;
  for (int i = 1; i <= 24; i++) {
    float f = float(i);
    if (oa) { if (fgLumV(uv - sH * f, v, texel) < thr) a = f; else oa = false; }
    if (ob) { if (fgLumV(uv + sH * f, v, texel) < thr) b = f; else ob = false; }
    if (oc) { if (fgLumV(uv - sV * f, v, texel) < thr) c = f; else oc = false; }
    if (od) { if (fgLumV(uv + sV * f, v, texel) < thr) d = f; else od = false; }
    if (!(oa || ob || oc || od)) break;
  }
  float w = (a + b + 1.0) * mH, h = (c + d + 1.0) * mV;
  // a pane is 0.6-3.4 m tall and at least 0.35 m wide; wider than 6 m (or running
  // off the march) is a ribbon window: lit by bay along it, its centre unknown
  bool tallOk = h >= 0.6 && h <= 3.4 && !(oc || od) && (c + d + 1.0) * kV >= 3.0 * rs;
  bool wideOk = w >= 0.35 && (a + b + 1.0) * kH >= 3.0 * rs;
  bool ribbon = oa || ob || w > 6.0;
  if (!tallOk || !wideOk) return vec4(0.0, 0.0, 0.0, 0.0); // not a window: leave it to the drawn grid
  return vec4(inPane, conf, ribbon ? 0.0 : (b - a) * 0.5 * mH, (d - c) * 0.5 * mV);
}
`
