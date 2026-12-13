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
