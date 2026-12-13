// Port of the app's lens blur (src/render/DofPass.ts). Coordinates follow the
// app (GL: uv and pixel offsets from the bottom left); textures are read with
// v flipped. Tile max/dilate passes work in texel space, where the flip does
// not matter.

struct DofU {
  // focalMm, fNumber, focusM, sensorWmm
  s0: vec4<f32>,
  // tiltShift: tan(half fov) x, y; projection centre offset x, y
  s1: vec4<f32>,
  // tilt axis x, y, 1/J; widthPx
  s2: vec4<f32>,
  // maxCoc, edgeSoft, aspect, highlight threshold
  s3: vec4<f32>,
  // blades, bladeCurve, bladeRotation, squeeze
  s4: vec4<f32>,
  // catEye, bokehEdge, onion, fringe
  s5: vec4<f32>,
  // sampleCount, spin x, spin y, areaK
  s6: vec4<f32>,
  // full W, H, dilate radius, anamorphic edge-bokeh bend
  s7: vec4<f32>,
  // half W, H, quarter W, H
  s8: vec4<f32>,
}

@group(0) @binding(0) var<uniform> u: DofU;
@group(0) @binding(1) var smp_lin: sampler;
@group(0) @binding(2) var smp_near: sampler;
@group(0) @binding(3) var tex_a: texture_2d<f32>;
@group(0) @binding(4) var tex_b: texture_2d<f32>;
@group(0) @binding(5) var tex_c: texture_2d<f32>;
@group(0) @binding(6) var tex_vz: texture_2d<f32>;

const PI: f32 = 3.14159265;
const TILE: i32 = 16;
const GOLDEN: f32 = 2.39996323;

@vertex fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

fn gl_uv(p: vec4<f32>, size: vec2<f32>) -> vec2<f32> { return vec2<f32>(p.x / size.x, 1.0 - p.y / size.y); }
fn flip(uv: vec2<f32>) -> vec2<f32> { return vec2<f32>(uv.x, 1.0 - uv.y); }
fn lin(t: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(t, smp_lin, flip(uv), 0.0); }
fn nea(t: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(t, smp_near, flip(uv), 0.0); }
fn texel() -> vec2<f32> { return 1.0 / u.s7.xy; }

// aperture --------------------------------------------------------------------
fn irisRadius(theta: f32) -> f32 {
  let blades = u.s4.x;
  if (blades < 3.0) { return 1.0; }
  let seg = 2.0 * PI / blades;
  let t = theta + u.s4.z;
  let a = t - seg * floor(t / seg) - seg * 0.5;
  let r = cos(PI / blades) / cos(a);
  return mix(r, 1.0, u.s4.y);
}
fn stretch(v: vec2<f32>) -> vec2<f32> { let sq = u.s4.w; return v * vec2<f32>(1.0 / sqrt(sq), sqrt(sq)); }
fn unstretch(p: vec2<f32>) -> vec2<f32> { let sq = u.s4.w; return p * vec2<f32>(sqrt(sq), 1.0 / sqrt(sq)); }
// anamorphic edge bokeh (app DofPass anaWarp / anaUnwarp): s7.w = bend amount
fn ana_frame(uv: vec2<f32>) -> vec4<f32> {
  // x, y: radial unit; z: r² (0 centre, 1 corner); w: rotation angle
  let aspect = u.s3.z;
  let p = (uv - 0.5) * vec2<f32>(aspect, 1.0);
  let rl = max(length(p), 1e-4);
  let r2 = rl * rl / (0.25 * (aspect * aspect + 1.0));
  return vec4<f32>(p / rl, r2, u.s7.w * r2 * 0.4 * sin(2.0 * atan2(p.y, p.x)));
}
fn anaWarp(o: vec2<f32>, size: f32, uv: vec2<f32>) -> vec2<f32> {
  let b = u.s7.w;
  if (b <= 0.0 || length((uv - 0.5)) < 1e-5) { return o; }
  let f = ana_frame(uv);
  let n = f.xy; let t = vec2<f32>(-n.y, n.x);
  let ot = dot(o, t) / size;
  let on = dot(o, n) / size - b * f.z * 0.22 * ot * ot;
  let w = (t * ot + n * on) * size;
  let ca = cos(f.w); let sa = sin(f.w);
  return vec2<f32>(ca * w.x - sa * w.y, sa * w.x + ca * w.y);
}
fn anaUnwarp(w: vec2<f32>, size: f32, uv: vec2<f32>) -> vec2<f32> {
  let b = u.s7.w;
  if (b <= 0.0 || length((uv - 0.5)) < 1e-5) { return w; }
  let f = ana_frame(uv);
  let ca = cos(-f.w); let sa = sin(-f.w);
  let v = vec2<f32>(ca * w.x - sa * w.y, sa * w.x + ca * w.y);
  let n = f.xy; let t = vec2<f32>(-n.y, n.x);
  let ot = dot(v, t) / size;
  let on = dot(v, n) / size + b * f.z * 0.22 * ot * ot;
  return (t * ot + n * on) * size;
}
fn catOffset(uv: vec2<f32>) -> vec2<f32> { return (uv - 0.5) * vec2<f32>(u.s3.z, 1.0) * u.s5.x * 1.4; }

fn excessOf(c: vec3<f32>, coc: f32) -> vec3<f32> {
  let l = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let k = max(l - u.s3.w, 0.0) / max(l, 1e-6);
  return c * k * smoothstep(2.0, 4.0, abs(coc));
}

// 1. circle of confusion -------------------------------------------------------
fn sanitize(c: vec3<f32>) -> vec3<f32> {
  if (any(c != c) || any(abs(c) > vec3<f32>(3.0e38))) { return vec3<f32>(0.0); }
  return clamp(c, vec3<f32>(0.0), vec3<f32>(60000.0));
}
@fragment fn fs_coc(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let vUv = gl_uv(pos, u.s7.xy);
  let px = vec2<i32>(floor(pos.xy));
  let a = textureLoad(tex_a, px, 0);
  let c = sanitize(a.rgb / max(a.a, 1e-6));
  let dist = textureLoad(tex_vz, px, 0).r;
  let f = u.s0.x * 0.001;
  var S = max(u.s0.z, f * 1.01);
  if (u.s2.z != 0.0) {
    let r = (vUv * 2.0 - 1.0 + u.s1.zw) * u.s1.xy;
    let den = 1.0 - S * dot(r, u.s2.xy) * u.s2.z;
    S = select(1e9, max(S / den, f * 1.01), den > 1e-4);
  }
  let D = max(dist, f * 1.01);
  let cocM = (f * f) / (u.s0.y * (S - f)) * (D - S) / D;
  var cocPx = cocM * 1000.0 / u.s0.w * u.s2.w * 0.5;
  let p = (vUv - 0.5) * vec2<f32>(u.s3.z, 1.0);
  cocPx += sign(cocPx + 1e-4) * u.s3.y * dot(p, p) * u.s2.w * 0.004;
  return vec4<f32>(c, clamp(cocPx, -u.s3.x, u.s3.x));
}

// 2. tiles: max |coc| and max near coc ----------------------------------------
@fragment fn fs_tile(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let base = vec2<i32>(floor(pos.xy)) * TILE;
  let lim = vec2<i32>(textureDimensions(tex_a)) - 1;
  var mx = 0.0;
  var nr = 0.0;
  for (var y = 0; y < TILE; y += 2) {
    for (var x = 0; x < TILE; x += 2) {
      let c = textureLoad(tex_a, min(base + vec2<i32>(x, y), lim), 0).a;
      mx = max(mx, abs(c));
      nr = max(nr, -c);
    }
  }
  return vec4<f32>(mx, nr, 0.0, 1.0);
}

@fragment fn fs_dilate(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let p = vec2<i32>(floor(pos.xy));
  let lim = vec2<i32>(textureDimensions(tex_a)) - 1;
  let own = textureLoad(tex_a, p, 0).rg;
  var mx = own.r;
  var nr = own.g;
  let radius = i32(u.s7.z);
  for (var y = -8; y <= 8; y++) {
    for (var x = -8; x <= 8; x++) {
      if (abs(x) > radius || abs(y) > radius) { continue; }
      let t = textureLoad(tex_a, clamp(p + vec2<i32>(x, y), vec2<i32>(0), lim), 0).rg;
      let reach = (max(abs(f32(x)), abs(f32(y))) - 1.0) * f32(TILE);
      if (t.r > reach) { mx = max(mx, t.r); }
      if (t.g > reach) { nr = max(nr, t.g); }
    }
  }
  return vec4<f32>(mx, nr, 0.0, 1.0);
}

// 3. half-res prefilter (highlight excess removed) and quarter-res excess -----
@fragment fn fs_prefilter(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let vUv = gl_uv(pos, u.s8.xy);
  var acc = vec3<f32>(0.0);
  var coc = 0.0;
  var cmin = 1e9;
  var cmax = -1e9;
  for (var i = 0; i < 4; i++) {
    let o = vec2<f32>(f32(i & 1), f32(i >> 1u)) - 0.5;
    let s = lin(tex_a, vUv + o * texel());
    acc += s.rgb - excessOf(s.rgb, s.a);
    coc += s.a;
    cmin = min(cmin, s.a);
    cmax = max(cmax, s.a);
  }
  var c = coc * 0.25;
  if (cmax - cmin > 4.0) { c = cmin; }
  return vec4<f32>(acc * 0.25, c);
}

@fragment fn fs_excess(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let vUv = gl_uv(pos, u.s8.zw);
  var e = vec3<f32>(0.0);
  var coc = 0.0;
  for (var i = 0; i < 4; i++) {
    let o = (vec2<f32>(f32(i & 1), f32(i >> 1u)) - 0.5) * 2.0;
    let s = lin(tex_a, vUv + o * texel());
    e += excessOf(s.rgb, s.a);
    coc += s.a;
  }
  return vec4<f32>(e * 4.0, coc * 0.25);
}

// 4. gather (tex_a half colour + coc, tex_b dilated tiles) --------------------
fn gather(pos: vec4<f32>, near: bool) -> vec4<f32> {
  let vUv = gl_uv(pos, u.s8.xy);
  let center = lin(tex_a, vUv);
  let tile = nea(tex_b, vUv).rg;
  let R = select(tile.r, tile.g, near);
  if (R < 0.75) { return select(vec4<f32>(center.rgb, 1.0), vec4<f32>(0.0), near); }
  let cat = catOffset(vUv);
  let sampleCount = i32(u.s6.x);
  let n = f32(sampleCount);
  var acc = vec3<f32>(0.0);
  var wsum = 0.0;
  var cover = 0.0;
  let centerFar = max(center.a, 0.0);
  let holeFill = !near && center.a < -0.5;
  for (var i = 0; i < 512; i++) {
    if (i >= sampleCount) { break; }
    let fi = f32(i) + u.s6.z;
    let r = sqrt(fi / n);
    let theta = fi * GOLDEN + u.s6.y;
    let unit = vec2<f32>(cos(theta), sin(theta)) * r * irisRadius(theta + select(0.0, PI, near));
    if (length(unit * select(1.0, -1.0, near) + cat) > 1.0) { continue; }
    let o = anaWarp(stretch(unit) * R, R, vUv);
    let s = lin(tex_a, vUv - o * texel());
    var c = select(s.a, -s.a, near);
    if (holeFill) {
      if (s.a < -0.5) { continue; }
      c = R;
    } else if (c <= 0.0) { continue; }
    if (!near && !holeFill && s.a > centerFar) { c = min(c, max(centerFar, 1.0) * 1.5 + 1.0); }
    let d = r * R;
    let inside = clamp(c - d + 0.5, 0.0, 1.0);
    if (inside <= 0.0) { continue; }
    let rel = clamp(d / c, 0.0, 1.0);
    var prof = 1.0 + u.s5.y * (rel * rel - 0.33) * 1.5;
    prof *= 1.0 + u.s5.z * 0.5 * sin(rel * 30.0);
    let w = inside * max(prof, 0.05) * (R * R) / max(c * c, 0.25);
    acc += s.rgb * w;
    wsum += w;
    let ramp = select(1.0, smoothstep(0.75, 2.0, c), near);
    cover += inside * ramp * (R * R) / max(c * c, 0.25);
  }
  if (near) {
    let a = clamp(cover / n, 0.0, 1.0);
    return select(vec4<f32>(0.0), vec4<f32>(acc / wsum * a, a), wsum > 0.0);
  }
  return select(vec4<f32>(center.rgb, 1.0), vec4<f32>(acc / wsum, 1.0), wsum > 0.0);
}
@fragment fn fs_gather_far(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> { return gather(pos, false); }
@fragment fn fs_gather_near(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> { return gather(pos, true); }

// 5. composite (tex_a full coc buffer, tex_b far, tex_c near) ----------------
@fragment fn fs_composite(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let vUv = gl_uv(pos, u.s7.xy);
  let sharp = textureLoad(tex_a, vec2<i32>(floor(pos.xy)), 0);
  let far = lin(tex_b, vUv).rgb;
  let nearF = lin(tex_c, vUv);
  let t = smoothstep(0.75, 2.0, abs(sharp.a));
  var col = mix(sharp.rgb, far, t);
  col = col * (1.0 - nearF.a) + nearF.rgb;
  return vec4<f32>(col, 1.0);
}

// 6. highlight sprites (tex_b quarter excess, tex_a coc buffer, tex_c near) ----
struct SpriteOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) energy: vec3<f32>,
  @location(1) local: vec2<f32>,
  @location(2) coc: f32,
  @location(3) center_uv: vec2<f32>,
}

@vertex fn vs_sprite(@builtin(vertex_index) vi: u32, @builtin(instance_index) id: u32) -> SpriteOut {
  var o: SpriteOut;
  let qs = vec2<i32>(u.s8.zw);
  // texel (x, y) of the excess texture; y counted from the bottom as in GL
  let tx = i32(id) % qs.x;
  let ty_gl = i32(id) / qs.x;
  let e = textureLoad(tex_b, vec2<i32>(tx, qs.y - 1 - ty_gl), 0);
  let c = abs(e.a);
  let lum = dot(e.rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (lum < 1e-4 || c < 2.0) { o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); return o; }
  let outSize = u.s7.xy;
  let centerUv = (vec2<f32>(f32(tx), f32(ty_gl)) + 0.5) / u.s8.zw;
  let sq = u.s4.w;
  var half_ = c * vec2<f32>(1.0 / sqrt(sq), sqrt(sq)) + 1.5;
  if (u.s7.w > 0.0) { half_ = vec2<f32>(c * sqrt(sq) * (1.0 + 0.3 * u.s7.w)) + 1.5; }
  // two triangles over the quad
  var corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0));
  let corner = corners[vi];
  let px = centerUv * outSize + corner * half_;
  o.pos = vec4<f32>(px / outSize * 2.0 - 1.0, 0.0, 1.0);
  o.local = corner * half_;
  o.coc = e.a;
  o.center_uv = centerUv;
  o.energy = e.rgb / (PI * c * c * u.s6.w);
  return o;
}

@fragment fn fs_sprite(in: SpriteOut) -> @location(0) vec4<f32> {
  let c = abs(in.coc);
  let q = unstretch(anaUnwarp(in.local, c, in.center_uv)) / c * select(1.0, -1.0, in.coc < 0.0);
  let theta = atan2(q.y, q.x);
  let rr = length(q);
  let edgeAA = 1.0 / c;
  let ir = irisRadius(theta);
  let iris = 1.0 - smoothstep(ir - edgeAA, ir + edgeAA, rr);
  let cat = 1.0 - smoothstep(1.0 - edgeAA, 1.0 + edgeAA, length(q + catOffset(in.center_uv)));
  let m = iris * cat;
  if (m <= 0.0) { discard; }
  let rel = clamp(rr / ir, 0.0, 1.0);
  var prof = 1.0 + u.s5.y * (rel * rel - 0.33) * 1.5;
  prof *= 1.0 + u.s5.z * 0.5 * sin(rel * 30.0);
  let rim = select(vec3<f32>(0.85, 1.15, 0.88), vec3<f32>(1.15, 0.82, 1.2), in.coc < 0.0);
  let tint = mix(vec3<f32>(1.0), rim, u.s5.w * smoothstep(0.7, 1.0, rel));
  // gl_FragCoord / outSize
  let uv = vec2<f32>(in.pos.x, u.s7.y - in.pos.y) / u.s7.xy;
  let destCoc = lin(tex_a, uv).a;
  var occl = 1.0;
  if (in.coc > 0.0) {
    occl *= smoothstep(in.coc * 0.4, in.coc * 0.7, destCoc);
    occl *= 1.0 - lin(tex_c, uv).a;
  }
  // alpha 0: the camera pass divides by alpha (the composite's 1)
  return vec4<f32>(in.energy * m * max(prof, 0.05) * tint * occl, 0.0);
}
