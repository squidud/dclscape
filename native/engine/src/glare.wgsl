// Port of the app's lens glare (src/render/GlarePass.ts). GL conventions
// (uv from the bottom left); every texture is stored top row first and read
// with v flipped.

struct GlareU {
  // exposure, 1/exposure, aspect (glare target), hdrRestore
  g0: vec4<f32>,
  // sunCellUv, sunCellR, psf threshold
  g1: vec4<f32>,
  // psf gain, spriteFull, squeeze, ghostCount
  g2: vec4<f32>,
  // ghostGain, blades, bladeCurve, ghost iris rotation
  g3: vec4<f32>,
  // dispersion, streakLen, streakGain, halo
  g4: vec4<f32>,
  // streakColor, dirtAmount
  g5: vec4<f32>,
  // sunUv, sunAmt, veil
  g6: vec4<f32>,
  // sunTint, sunVeil
  g7: vec4<f32>,
  // veilTint, dirtBlur
  g8: vec4<f32>,
  // sunGhost (energy), hasDirt
  g9: vec4<f32>,
  // dropBlur, dropAmount, hasDrops, dropOffsetMax
  g10: vec4<f32>,
  // pyramid size, level-1 cells
  g11: vec4<f32>,
  // level-2 cells, glare target size
  g12: vec4<f32>,
  // full size, sun visibility, drop time
  g13: vec4<f32>,
  // drop density, drop aspect, full texel x, y
  g14: vec4<f32>,
  ghost_pos: array<vec4<f32>, 3>,
  ghost_size: array<vec4<f32>, 3>,
  ghost_tint: array<vec4<f32>, 12>,
}

@group(0) @binding(0) var<uniform> u: GlareU;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var tex_in: texture_2d<f32>;
@group(0) @binding(3) var pyramid: texture_2d<f32>;
@group(0) @binding(4) var glare_t: texture_2d<f32>;
@group(0) @binding(5) var psf_t: texture_2d<f32>;
@group(0) @binding(6) var dirt_t: texture_2d<f32>;
@group(0) @binding(7) var drops_t: texture_2d<f32>;

fn flip(uv: vec2<f32>) -> vec2<f32> { return vec2<f32>(uv.x, 1.0 - uv.y); }
fn ghost_pos(i: i32) -> f32 { return u.ghost_pos[i / 4][i % 4]; }
fn ghost_size(i: i32) -> f32 { return u.ghost_size[i / 4][i % 4]; }
fn sanitize(c: vec3<f32>) -> vec3<f32> {
  if (any(c != c) || any(abs(c) > vec3<f32>(3.0e38))) { return vec3<f32>(0.0); }
  return min(max(c, vec3<f32>(0.0)), vec3<f32>(60000.0));
}

@vertex fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

// 1. pyramid level 0: 4x4 box of the frame, exposed ---------------------------
@fragment fn fs_down(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let size = u.g11.xy;
  let vUv = vec2<f32>(p.x / size.x, 1.0 - p.y / size.y);
  let t = u.g14.zw;
  let rd = func_in(vUv + t * vec2<f32>(-1.0, -1.0)) + func_in(vUv + t * vec2<f32>(1.0, -1.0)) + func_in(vUv + t * vec2<f32>(-1.0, 1.0)) + func_in(vUv + t * vec2<f32>(1.0, 1.0));
  return vec4<f32>(sanitize(rd * 0.25 * u.g0.x), 1.0);
}
fn func_in(uv: vec2<f32>) -> vec3<f32> {
  let a = textureSampleLevel(tex_in, smp, flip(uv), 0.0);
  return a.rgb / max(a.a, 1e-6);
}

// mip chain as the viewport builds it (ANGLE/D3D GenerateMips): each texel of
// the smaller level is one bilinear sample of the level above at its centre.
// On odd sizes this does not weigh every texel equally; the app's glare (veil,
// halo, dirt lighting) was tuned on exactly this. tex_in = the level above.
@fragment fn fs_mip(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let src = vec2<u32>(textureDimensions(tex_in));
  let dst = vec2<f32>(max(src / 2u, vec2<u32>(1u)));
  return textureSampleLevel(tex_in, smp, p.xy / dst, 0.0);
}

fn pyr(uv: vec2<f32>, lod: f32) -> vec3<f32> { return textureSampleLevel(pyramid, smp, flip(uv), lod).rgb; }

// Where a cell's light is (as lightOf in GlarePass.ts): read in taps of 4 px, so a flare moves with the sun
// instead of standing still until the sun reaches the next cell of the grid.
struct Light {
  c: vec3<f32>,   // mean colour of the cell
  at: vec2<f32>,  // where its light is, in cells from its middle
  yy: f32,        // mean square of that height, for the spread
}
fn peak(c: vec3<f32>) -> f32 { return max(max(c.r, c.g), c.b); }
fn light_of(cell: vec2<f32>, size: vec2<f32>, n: i32) -> Light {
  let sun = u.g1.xy;
  let sunR = u.g1.z;
  let asp = vec2<f32>(u.g0.z, 1.0);
  // the sun's clipped energy comes back by the light in a window of one cell around it: the same wherever it stands
  var win = 1.0;
  var boost = 0.0;
  if (length((cell - sun) * asp) < sunR * 1.6 + size.y) {
    var w = vec3<f32>(0.0);
    for (var k = 0; k < 16; k++) { w += pyr(sun + ((vec2<f32>(f32(k % 4), f32(k / 4)) + 0.5) / 4.0 - 0.5) * size, 0.0); }
    win = max(peak(w) / 16.0, 1e-6);
    boost = u.g0.w * smoothstep(300.0, 2500.0, 0.8 * win);
  }
  var o: Light;
  var sum = 0.0;
  let nf = f32(n);
  for (var k = 0; k < n * n; k++) {
    let d = (vec2<f32>(f32(k % n), f32(k / n)) + 0.5) / nf - 0.5;
    let uv = cell + d * size;
    var c = pyr(uv, 0.0);
    let nearSun = 1.0 - smoothstep(sunR, sunR * 1.6, length((uv - sun) * asp));
    c *= 1.0 + boost * nearSun * smoothstep(0.3, 1.0, peak(c) / win);
    let l = peak(c);
    o.c += c;
    o.at += d * l;
    o.yy += d.y * d.y * l;
    sum += l;
  }
  o.c /= nf * nf;
  o.at /= max(sum, 1e-9);
  o.yy /= max(sum, 1e-9);
  return o;
}

// quad corner for vertex i of two triangles, -1..1
fn corner(vi: u32) -> vec2<f32> {
  var c = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0));
  return c[vi];
}
fn cell_of(id: u32, cols: f32, rows: f32) -> vec2<f32> {
  let n = i32(id);
  let c = i32(cols);
  return vec2<f32>(f32(n % c) + 0.5, f32(n / c) + 0.5) / vec2<f32>(cols, rows);
}
const OFF: vec4<f32> = vec4<f32>(2.0, 2.0, 2.0, 1.0);

// 2a. diffraction PSF sprites --------------------------------------------------
struct PsfOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) frac_: f32,
}
@vertex fn vs_psf(@builtin(vertex_index) vi: u32, @builtin(instance_index) id: u32) -> PsfOut {
  var o: PsfOut;
  let cell = cell_of(id, u.g11.z, u.g11.w);
  let size = 1.0 / u.g11.zw;
  let li = light_of(cell, size, 2);
  let c = li.c;
  let I = peak(c);
  let threshold = u.g1.w;
  if (I < threshold) { o.pos = OFF; return o; }
  let fr = clamp(0.1 * pow(I / threshold, 0.3333), 0.04, 1.0);
  let half_ = vec2<f32>(u.g2.y * fr * 0.5 / u.g0.z * u.g2.z, u.g2.y * fr * 0.5);
  let q = corner(vi);
  let pos = cell + li.at * size + q * half_;
  o.pos = vec4<f32>(pos * 2.0 - 1.0, 0.0, 1.0);
  o.uv = 0.5 + q * 0.5 * fr;
  o.frac_ = fr;
  o.color = c;
  return o;
}
@fragment fn fs_psf(in: PsfOut) -> @location(0) vec4<f32> {
  let r = length(in.uv - 0.5) * 2.0 / max(in.frac_, 1e-3);
  let w = 1.0 - smoothstep(0.55, 1.0, r);
  return vec4<f32>(in.color * textureSampleLevel(psf_t, smp, flip(in.uv), 0.0).rgb * u.g2.x * w, 1.0);
}

// 2b. ghosts --------------------------------------------------------------------
struct GhostOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec3<f32>,
  @location(1) local: vec2<f32>,
  @location(2) seed: f32,
  @location(3) dir: vec2<f32>,
  @location(4) off: f32,
}
fn ghost_vertex(vi: u32, gi: i32, sp: vec2<f32>, c: vec3<f32>) -> GhostOut {
  var o: GhostOut;
  let aspect = u.g0.z;
  let squeeze = u.g2.z;
  let offset = (sp - 0.5) * vec2<f32>(aspect, 1.0);
  let offAxis = length(offset);
  let size = ghost_size(gi) * (1.0 + min(offAxis, 1.2) * 0.3);
  let half_ = vec2<f32>(size / aspect / squeeze, size);
  let areaUv = 3.14159 * half_.x * half_.y;
  let cellArea2 = 1.0 / u.g12.xy;
  var e = c * u.ghost_tint[gi].xyz * u.g3.x * (cellArea2.x * cellArea2.y) / areaUv;
  e *= 1.0 - 0.6 * smoothstep(0.22, 1.3, offAxis);
  if (f32(gi) >= u.g2.w || max(max(e.r, e.g), e.b) < 0.0015) { o.pos = OFF; return o; }
  let centre = 0.5 + (sp - 0.5) * ghost_pos(gi);
  let q = corner(vi);
  let pos = centre + q * half_ * 1.15;
  o.pos = vec4<f32>(pos * 2.0 - 1.0, 0.0, 1.0);
  o.local = q * 1.15;
  o.color = e;
  o.seed = f32(gi);
  o.dir = select(vec2<f32>(0.0), offset / offAxis, offAxis > 1e-4);
  o.off = offAxis * abs(ghost_pos(gi));
  return o;
}
@vertex fn vs_ghost(@builtin(vertex_index) vi: u32, @builtin(instance_index) id: u32) -> GhostOut {
  let gi = i32(id % 12u);
  let cell = cell_of(id / 12u, u.g12.x, u.g12.y);
  if (f32(gi) >= u.g2.w) { var o: GhostOut; o.pos = OFF; return o; }
  let size = 1.0 / u.g12.xy;
  let li = light_of(cell, size, 4);
  return ghost_vertex(vi, gi, cell + li.at * size, li.c);
}
@vertex fn vs_sun_ghost(@builtin(vertex_index) vi: u32, @builtin(instance_index) id: u32) -> GhostOut {
  return ghost_vertex(vi, i32(id), u.g6.xy, u.g9.xyz * u.g13.z);
}
fn iris(p: vec2<f32>) -> f32 {
  let r = length(p);
  let blades = u.g3.y;
  if (blades < 3.0) { return r; }
  let a = atan2(p.y, p.x) + u.g3.w;
  let seg = 6.2831853 / blades;
  let d = cos(floor(0.5 + a / seg) * seg - a) * r;
  return mix(d / cos(3.14159 / blades), r, u.g3.z);
}
fn hash1(x: f32) -> f32 { return fract(sin(x) * 43758.5453); }
fn ghostShape(p: vec2<f32>, soft: f32, ring: f32, fw: f32) -> f32 {
  let d = iris(p);
  let aa = fw * 1.5 + soft;
  let disc = 1.0 - smoothstep(1.0 - aa, 1.0, d);
  let rim = smoothstep(0.7, 1.0, d) * disc;
  let caustic = exp(-pow((d - 0.71) * 10.0, 2.0));
  let filled = disc * (0.57 + 0.55 * rim + 0.18 * caustic);
  let annulus = disc * smoothstep(0.62, 0.92, d) * 2.4;
  return mix(filled, annulus, ring);
}
@fragment fn fs_ghost(in: GhostOut) -> @location(0) vec4<f32> {
  let h1 = hash1(in.seed * 91.7 + 3.1);
  let h2 = hash1(in.seed * 17.3 + 9.4);
  let h3 = hash1(in.seed * 53.9 + 1.2);
  let soft = mix(0.015, 0.28, h2 * h2);
  let ring = step(0.78, h3);
  let ca = u.g4.x * (0.5 + h1);
  // fwidth of each channel's iris distance, taken in uniform control flow
  let pr = in.local * (1.0 - ca);
  let pb = in.local * (1.0 + ca);
  let fr = fwidth(iris(pr));
  let fg = fwidth(iris(in.local));
  let fb = fwidth(iris(pb));
  var body = vec3<f32>(ghostShape(pr, soft, ring, fr), ghostShape(in.local, soft, ring, fg), ghostShape(pb, soft, ring, fb));
  let cut = length(in.local + in.dir * min(in.off, 1.4) * 1.1);
  body *= 1.0 - smoothstep(1.12 - soft * 0.5, 1.18 + soft, cut);
  body *= mix(0.85, 1.1, h1);
  return vec4<f32>(in.color * body, 1.0);
}

// 2c. anamorphic streak ---------------------------------------------------------
struct StreakOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec3<f32>,
  @location(1) local: vec2<f32>,
}
@vertex fn vs_streak(@builtin(vertex_index) vi: u32, @builtin(instance_index) id: u32) -> StreakOut {
  var o: StreakOut;
  let cell = cell_of(id, u.g12.x, u.g12.y);
  let cellArea2 = 1.0 / u.g12.xy;
  let up = vec2<f32>(0.0, cellArea2.y);
  let li = light_of(cell, cellArea2, 4);
  let la = light_of(cell + up, cellArea2, 4);
  let lb = light_of(cell - up, cellArea2, 4);
  let c = li.c;
  let lu = peak(c);
  let lA = peak(la.c);
  let lB = peak(lb.c);
  let all_ = max(lu + lA + lB, 1e-6);
  let mid = (li.at * lu + (la.at + vec2<f32>(0.0, 1.0)) * lA + (lb.at - vec2<f32>(0.0, 1.0)) * lB) / all_;
  let yy = (li.yy * lu + (la.yy + 2.0 * la.at.y + 1.0) * lA + (lb.yy - 2.0 * lb.at.y + 1.0) * lB) / all_;
  let spread = sqrt(max(yy - mid.y * mid.y, 0.0));
  let hy = mix(0.0022, cellArea2.y * 2.2, smoothstep(0.586, 0.81, spread));
  let half_ = vec2<f32>(u.g4.y * 0.5, max(hy, 0.0022));
  let area = 4.0 * half_.x * half_.y * 0.165;
  let e = c * u.g4.z * (cellArea2.x * cellArea2.y) / area;
  if (max(max(e.r, e.g), e.b) < 0.002 * 0.0022 / half_.y) { o.pos = OFF; return o; }
  let centre = cell + mid * cellArea2;
  // one pixel of the glare target more above and below: the line is thinner than that
  let q = corner(vi) * vec2<f32>(1.0, 1.0 + 1.0 / u.g12.w / half_.y);
  o.pos = vec4<f32>((centre + q * half_) * 2.0 - 1.0, 0.0, 1.0);
  o.local = q;
  o.color = e;
  return o;
}
fn erf(x: f32) -> f32 {
  let q = x * x;
  return sign(x) * sqrt(1.0 - exp(-q * (1.2732 + 0.147 * q) / (1.0 + 0.147 * q)));
}
@fragment fn fs_streak(in: StreakOut) -> @location(0) vec4<f32> {
  let x = abs(in.local.x);
  // the line's profile exp(-9 y^2) averaged over the pixel: read at its middle, a line this thin
  // flickered as it slid from one row of pixels to the next
  let p = max(fwidth(in.local.y), 1e-4);
  let across = 0.2954 * (erf(3.0 * (in.local.y + 0.5 * p)) - erf(3.0 * (in.local.y - 0.5 * p))) / p;
  let s = exp(-x * 3.0) * across * (1.0 - x);
  let tint = mix(u.g5.xyz, vec3<f32>(1.0), exp(-x * 30.0) * 0.6);
  return vec4<f32>(in.color * tint * s, 1.0);
}

// 3. animated raindrops on the front element (1536 x 864) ---------------------
fn h3(p: vec2<f32>) -> vec3<f32> {
  let q = vec3<f32>(dot(p, vec2<f32>(127.1, 311.7)), dot(p, vec2<f32>(269.5, 183.3)), dot(p, vec2<f32>(419.2, 371.9)));
  return fract(sin(q) * 43758.5453);
}
@fragment fn fs_raindrops(@builtin(position) pp: vec4<f32>) -> @location(0) vec4<f32> {
  let vUv = vec2<f32>(pp.x / 1536.0, 1.0 - pp.y / 864.0);
  let time = u.g13.w;
  let density = u.g14.x;
  let offMax = u.g10.w;
  let P = vec2<f32>(vUv.x * u.g14.y, vUv.y);
  var cov = 0.0;
  var rim = 0.0;
  var off = vec2<f32>(0.0);
  for (var L = 0; L < 3; L++) {
    let fl = f32(L);
    let S = select(select(18.0, 8.0, L == 1), 3.5, L == 0);
    let rMax = select(select(0.3, 0.33, L == 1), 0.36, L == 0) / S;
    let ci = floor(P * S);
    for (var j = -1; j <= 1; j++) {
      for (var i = -1; i <= 1; i++) {
        let c = ci + vec2<f32>(f32(i), f32(j));
        let h = h3(c + fl * 17.31);
        if (h.x > density) { continue; }
        let T = 3.0 + h.y * 7.0;
        let cyc = time / T + h.z;
        let ph = fract(cyc);
        let life = 0.8;
        if (ph > life) { continue; }
        let a = ph / life;
        let k = h3(c * 1.7 + floor(cyc) * 3.17 + fl * 5.3);
        var ctr = (c + 0.25 + 0.5 * k.xy) / S;
        var r = rMax * (0.45 + 0.55 * k.z) * smoothstep(0.0, 0.015, a);
        let run = select(smoothstep(0.45, 1.0, a) * select(0.05, 0.16, L == 0) * step(0.45, k.z), 0.0, L == 2);
        ctr.y -= run;
        let stretch = 1.0 + run * S * 0.6;
        r *= 1.0 - 0.35 * smoothstep(0.7, 1.0, a);
        let thin = 1.0 - smoothstep(0.82, 1.0, a);
        let d = P - ctr;
        let dn = vec2<f32>(d.x, select(d.y, d.y / stretch, d.y > 0.0));
        let q = length(dn) / max(r, 1e-5);
        if (q >= 1.0) { continue; }
        let cc = clamp((1.0 - q) * r * 864.0 / 1.5, 0.0, 1.0) * thin;
        if (cc > cov) {
          cov = cc;
          off = -1.55 * dn;
          rim = pow(q, 6.0);
        }
      }
    }
  }
  return vec4<f32>(cov, 0.5 + 0.5 * cov * off.x / offMax, 0.5 + 0.5 * cov * off.y / offMax, cov * rim);
}

// 4. composite ------------------------------------------------------------------
fn tent(uv: vec2<f32>, lod: f32) -> vec3<f32> {
  let t = exp2(lod) / u.g11.xy;
  var c = vec3<f32>(0.0);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let w = select(1.0, 2.0, i == 0) * select(1.0, 2.0, j == 0);
      c += pyr(uv + vec2<f32>(f32(i), f32(j)) * t, lod) * w;
    }
  }
  return c / 16.0;
}
fn irisR(t: f32) -> f32 {
  let blades = u.g3.y;
  if (blades < 3.0) { return 1.0; }
  let seg = 6.2831853 / blades;
  let m = t - seg * floor(t / seg);
  let d = cos(3.14159265 / blades) / cos(m - seg * 0.5);
  return mix(d, 1.0, u.g3.z);
}
fn dirt_at(uv: vec2<f32>, lod: f32) -> f32 { return textureSampleLevel(dirt_t, smp, flip(uv), lod).r; }
fn drops_at(uv: vec2<f32>, lod: f32) -> vec4<f32> { return textureSampleLevel(drops_t, smp, flip(uv), lod); }

@fragment fn fs_composite(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let size = u.g13.xy;
  let vUv = vec2<f32>(p.x / size.x, 1.0 - p.y / size.y);
  let aspect = u.g0.z;
  let invExposure = u.g0.y;
  let halo = u.g4.w;
  var col = sanitize(func_in(vUv));
  let g = textureSampleLevel(glare_t, smp, flip(vUv), 0.0).rgb;
  let h = pyr(vUv, 1.0) * 0.30 + pyr(vUv, 2.0) * 0.24 + pyr(vUv, 3.0) * 0.18 + tent(vUv, 4.0) * 0.13 + tent(vUv, 5.0) * 0.09 + tent(vUv, 6.0) * 0.06;
  let base = pyr(vUv, 0.0);
  let scatter = (h - base) * halo;
  var extra = g + scatter;
  if (u.g10.z > 0.5) {
    let dropBlur = u.g10.x;
    let bl = vec2<f32>(dropBlur / aspect, dropBlur);
    let lodD = log2(max(1.0, dropBlur * 864.0 / 2.0));
    var s = drops_at(vUv, lodD) * 0.4;
    for (var i = 0; i < 6; i++) {
      let t = f32(i) * 1.04719755;
      s += drops_at(vUv + vec2<f32>(cos(t), sin(t)) * bl * 0.6, lodD) * 0.1;
    }
    let c = s.r;
    if (c > 0.003) {
      let off = (s.gb - 0.5) * 2.0 * u.g10.w / c;
      let suv = clamp(vUv + vec2<f32>(off.x / aspect, off.y), vec2<f32>(0.001), vec2<f32>(0.999));
      var refr = pyr(suv, 1.0 + lodD * 0.5) * invExposure;
      refr *= 1.0 - 0.45 * clamp(s.a / c, 0.0, 1.0);
      col = mix(col, refr, clamp(c * u.g10.y, 0.0, 1.0));
    }
  }
  if (u.g9.w > 0.5) {
    let mid = pyr(vUv, 4.5);
    var wide = vec3<f32>(0.0);
    for (var j = -1; j <= 1; j++) {
      for (var i = -1; i <= 1; i++) {
        let wgt = select(1.0, 2.0, i == 0) * select(1.0, 2.0, j == 0);
        wide += pyr(vUv + vec2<f32>(f32(i) * 0.09 / aspect, f32(j) * 0.09), 5.0) * wgt;
      }
    }
    wide /= 16.0;
    var lit = mid * mid / (mid + 0.35) * 0.6 + wide * wide / (wide + 0.2) * 1.5 + pyr(vec2<f32>(0.5), 12.0) * 0.25;
    let sd = (vUv - u.g6.xy) * vec2<f32>(aspect, 1.0);
    lit += u.g7.xyz * u.g6.z * u.g13.z * exp(-dot(sd, sd) / 0.45);
    lit = min(lit, vec3<f32>(24.0));
    let dirtBlur = u.g8.w;
    let blur = vec2<f32>(dirtBlur / aspect, dirtBlur);
    let lod = log2(max(1.0, dirtBlur * 864.0 / 3.0));
    var d = dirt_at(vUv, lod) * 0.08;
    for (var i = 0; i < 6; i++) {
      let t = f32(i) * 1.04719755 + 0.5236;
      d += dirt_at(vUv + vec2<f32>(cos(t), sin(t)) * blur * 0.5 * irisR(t), lod) * (0.30 / 6.0);
    }
    for (var i = 0; i < 12; i++) {
      let t = f32(i) * 0.52359878;
      d += dirt_at(vUv + vec2<f32>(cos(t), sin(t)) * blur * 0.92 * irisR(t), lod) * (0.62 / 12.0);
    }
    let deposit = d * u.g5.w;
    let ambient = mid * 0.55 + wide * 0.45;
    col *= 1.0 - min(deposit * 3.0, 0.6);
    extra += deposit * (lit * 0.62 + ambient * 30.0);
  }
  let mean = pyr(vec2<f32>(0.5), 12.0);
  extra += max(mean - 0.5, vec3<f32>(0.0)) * u.g6.w * u.g8.xyz;
  if (u.g7.w > 0.0) {
    let sv = (vUv - u.g6.xy) * vec2<f32>(aspect, 1.0);
    extra += u.g7.xyz * u.g7.w * u.g13.z * (0.4 + 0.6 * exp(-length(sv) / 0.55));
  }
  let o = max(col + extra * invExposure, col * (1.0 - halo));
  return vec4<f32>(o, 1.0);
}
