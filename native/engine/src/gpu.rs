//! GPU side: a cache of uploaded tiles (evicted least-recently-used), and a
//! piece renderer. Draws are recorded once per piece into render bundles and
//! replayed for every sub-frame (only the camera buffer changes), so the CPU
//! cost of a draw is paid once, not 16 times.
//!
//! Each sub-frame can be drawn depth-only (for the occlusion test) or in
//! full, writing colour and the drawn tile's id (to learn what was visible).
//!
//! Prototype shading: the scan's albedo with a simple sun term. The app's
//! sky, clouds and lens come later; tile work is what this measures.

use crate::decode::{Decoded, MipChain, VERTEX_SIZE};
use glam::{DMat4, DVec3, DVec4};
use std::collections::{HashMap, HashSet};
use wgpu::util::DeviceExt;

pub const MARGIN: u32 = 4;

/// the bits of a half float (positive values)
pub fn f16_bits(v: f32) -> u16 {
    if v.is_nan() || v <= 0.0 { return 0; }
    if v >= 65504.0 { return 0x7bff; }
    if v < 6.103_515_6e-5 { return (v * 16_777_216.0).round() as u16; }
    let b = v.to_bits() + 0x1000; // round to nearest
    ((b >> 13) - (112 << 10)) as u16
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

struct GpuPrim {
    /// a block shared with many other tiles
    buf: wgpu::Buffer,
    /// its first vertex and its indices, counted from the start of `buf`
    vert: i32,
    idx: std::ops::Range<u32>,
    bind: wgpu::BindGroup,
}

/// something on the card waiting for its contents
pub enum Fill<'a> {
    /// one level of a texture
    Texels { tex: wgpu::Texture, mip: u32, w: u32, h: u32, px: &'a [u8] },
    /// a tile's vertices, primitive after primitive, then their indices
    Geometry { buf: wgpu::Buffer, at: u64, len: u64, tile: std::sync::Arc<Decoded> },
}

impl Fill<'_> {
    /// bytes on the way there (D3D12 wants images at 512 and rows at 256 bytes)
    fn size(&self) -> u64 {
        match self {
            Fill::Texels { w, h, .. } => (padded_row(w * 4) as u64 * *h as u64).next_multiple_of(512),
            Fill::Geometry { len, .. } => len.next_multiple_of(512),
        }
    }
    fn write(&self, out: &mut [u8]) {
        match self {
            Fill::Texels { w, px, .. } => {
                let (row, pad) = (*w as usize * 4, padded_row(w * 4) as usize);
                if row == pad { out[..px.len()].copy_from_slice(px); return; }
                for (o, i) in out.chunks_exact_mut(pad).zip(px.chunks_exact(row)) { o[..row].copy_from_slice(i); }
            }
            Fill::Geometry { tile, .. } => {
                let mut k = 0;
                let prims = || tile.prims.iter().filter(|p| !p.indices.is_empty());
                for b in prims().map(|p| &p.vertices[..]).chain(prims().map(|p| bytemuck::cast_slice(&p.indices))) {
                    out[k..k + b.len()].copy_from_slice(b);
                    k += b.len();
                }
            }
        }
    }
}

/// what a texture really takes: the card hands out memory for them 64 KB at a time
pub fn texture_room(bytes: u64) -> u64 {
    bytes.next_multiple_of(64 << 10)
}

struct GpuTile {
    prims: Vec<GpuPrim>,
    _textures: Vec<wgpu::Texture>,
    geometry: Option<crate::arena::Range>,
    center: DVec3,
    bytes: u64,
    last_used: u64,
    /// per image: the finest full-chain level uploaded
    levels: Vec<u32>,
}

impl Drop for GpuTile {
    /// free the card's memory now: measured 2026-12-10, merely dropping the handles left it
    /// allocated (real use kept climbing while our tiles shrank to a few MB)
    fn drop(&mut self) {
        for t in &self._textures {
            t.destroy();
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct CamUbo {
    vp: [f32; 16],
    light: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct TilePc {
    offset: [f32; 3],
    id: u32,
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct AccumPc {
    offset: [f32; 2],
    weight: f32,
    _pad: f32,
}

/// what lights one frame, from the app (see engine.rs AtmosFrame)
#[derive(Clone, Copy, Default)]
pub struct AtmosFrame {
    pub sun: DVec3,
    pub sun_disc: bool,
    /// 0 = no moon
    pub moon_radius: f64,
    pub moon: DVec3,
    pub lunar_scale: f64,
    /// metres, ECEF (takram altitudeCorrection)
    pub alt_corr: DVec3,
    pub geo_err: f64,
    pub albedo_scale: f64,
    /// debug: albedo only, no lighting or haze
    pub unlit: bool,
    /// the app's pre-exposure gain (runtime.preExposure)
    pub pre_exposure: f64,
    pub city: CityFrame,
    pub glass_reflections: bool,
    /// windows found by the app's model (glass.rs) are recorded; the even sheen of the walls too far off for them
    pub glass_found: bool,
    pub glass_far: f64,
    /// rows of the star catalogue -> tileset-frame rotation; None = no stars
    pub stars: Option<[DVec3; 3]>,
    /// radiance of a magnitude -2 star per covered pixel, and the point size in pixels
    pub star_k: f64,
    pub star_px: f64,
    pub shadow: Option<ShadowFrame>,
    /// fallen snow (0 none .. 1 deep) and this render's radians per pixel
    pub snow: f64,
    pub bounce: [f64; 2],
    pub px_angle: f64,
    /// lightning per sub-frame (index clamped): world direction to the flash, ground lux,
    /// sky glow cd/m^2, sky fill cd/m^2, cdUnits
    pub flash: [[f32; 8]; 32],
}

pub const SHADOW_SIZE: u32 = 2048;

/// the app's two sun-shadow cascades for one frame
#[derive(Clone, Copy)]
pub struct ShadowFrame {
    /// tileset frame -> each sun camera's view space
    pub view: [DMat4; 2],
    pub radius: [f64; 2],
    pub far: [f64; 2],
    pub shift: [f64; 4],
    /// dclShadowOn: fades the shadows in as the sun rises past -1 degree
    pub on: f64,
}

impl ShadowFrame {
    /// tileset frame -> the cascade's reversed-Z ortho clip (near 1 m -> z 1, far -> z 0)
    pub fn vp(&self, k: usize) -> DMat4 {
        let (r, n, f) = (self.radius[k], 1.0, self.far[k]);
        let p = DMat4::from_cols(
            DVec4::new(1.0 / r, 0.0, 0.0, 0.0),
            DVec4::new(0.0, 1.0 / r, 0.0, 0.0),
            DVec4::new(0.0, 0.0, 1.0 / (f - n), 0.0),
            DVec4::new(0.0, 0.0, f / (f - n), 1.0),
        );
        p * self.view[k]
    }
}

/// the app's CityLightsEffect uniforms for one frame (strength 0 = off)
#[derive(Clone, Copy, Default)]
pub struct CityFrame {
    /// street-map ENU frame in the tileset frame: rotation columns east, north, up, and origin (ECEF)
    pub enu_rot: [DVec3; 3],
    pub enu_origin: DVec3,
    pub has_map: bool,
    /// strength * cdUnits
    pub k: f64,
    pub urban: f64,
    pub urban_far: f64,
    pub street_on: f64,
    pub occupancy: f64,
    pub beta: f64,
    pub sky_glow: f64,
    /// this render's height in pixels (the facade windows are measured as if it were 720)
    pub frame_h: f64,
    pub px_angle: f64,
    pub pat_off: [f64; 2],
    pub minor_radius: f64,
    pub map_half: f64,
    pub water_z: [f64; 2],
    pub ground_z: f64,
    pub ground_on: bool,
    pub glow: [f64; 3],
    pub fill: [f64; 3],
}

/// the app's CameraPass params for one frame (see engine.rs CameraJob)
#[derive(Clone, Default)]
pub struct CameraFrame {
    pub exposure: f64,
    pub wb: [f64; 3],
    pub distortion: f64,
    pub mumps: f64,
    pub lens_fill: f64,
    pub ca: f64,
    pub vignette: f64,
    pub lens_contrast: f64,
    pub halation: f64,
    pub diff_blur: f64,
    pub rs_skew: [f64; 2],
    pub mode: u32,
    pub curve: u32,
    pub transform: u32,
    pub look: Vec<f32>,
    /// column-major 3x3
    pub gamut: [f64; 9],
    pub grain: f64,
    pub sharpen: f64,
    pub dynamic_range: f64,
    pub medium: u32,
    pub time: f64,
    pub dof: Option<crate::dof::DofFrame>,
    pub glare: Option<crate::glare::GlareFrame>,
    pub codec: Option<crate::engine::CodecJob>,
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct CamU {
    a0: [f32; 4],
    a1: [f32; 4],
    wb: [f32; 4],
    a2: [f32; 4],
    g0: [f32; 4],
    g1: [f32; 4],
    g2: [f32; 4],
    b0: [f32; 4],
    b1: [f32; 4],
    b2: [f32; 4],
    b3: [f32; 4],
    b4: [f32; 4],
    look: [[f32; 4]; 18],
}

const CAMERA_SHADER: &str = include_str!("camera.wgsl");

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct AtmosUbo {
    inv_vp: [f32; 16],
    origin: [f32; 4],
    cam_rel: [f32; 4],
    sun: [f32; 4],
    moon: [f32; 4],
    alt_corr: [f32; 4],
    radii: [f32; 4],
    misc: [f32; 4],
    piece: [f32; 4],
    enu0: [f32; 4],
    enu1: [f32; 4],
    enu2: [f32; 4],
    enu_rel: [f32; 4],
    c0: [f32; 4],
    c1: [f32; 4],
    c2: [f32; 4],
    c3: [f32; 4],
    glow: [f32; 4],
    fill: [f32; 4],
    vp: [f32; 16],
    inner: [f32; 4],
    star0: [f32; 4],
    star1: [f32; 4],
    star2: [f32; 4],
    star_k: [f32; 4],
    sh_view0: [f32; 16],
    sh_view1: [f32; 16],
    sh: [f32; 4],
    sh_far: [f32; 4],
    sh_shift: [f32; 4],
    cloud: [f32; 4],
    snow: [f32; 4],
    snow0: [f32; 4],
    snow1: [f32; 4],
    snow2: [f32; 4],
    snow_rel: [f32; 4],
    flash0: [f32; 4],
    flash1: [f32; 4],
    up: [f32; 4],
    glass: [f32; 4],
}

const ATMOS_SHADER: &str = include_str!("atmosphere.wgsl");
const LUT_TRANSMITTANCE: &[u8] = include_bytes!("../assets/atmosphere/transmittance.f16");
const LUT_SCATTERING: &[u8] = include_bytes!("../assets/atmosphere/scattering.f16");
const LUT_IRRADIANCE: &[u8] = include_bytes!("../assets/atmosphere/irradiance.f16");
const LUT_HIGHER_ORDER: &[u8] = include_bytes!("../assets/atmosphere/higher_order_scattering.f16");

struct Targets {
    w: u32,
    h: u32,
    color: wgpu::Texture,
    normal: wgpu::Texture,
    id: wgpu::Texture,
    depth: wgpu::Texture,
    /// readback for depth (f32) or ids (u32), rows padded to 256 bytes
    readback: wgpu::Buffer,
}

/// A tile didn't fit on the graphics card, not even after most others were dropped.
#[derive(Debug)]
pub struct CardFull;
impl std::fmt::Display for CardFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("The graphics card ran out of memory") }
}
impl std::error::Error for CardFull {}

pub struct Gpu {
    /// kept for generate_report (wgpu's own resource counts)
    instance: wgpu::Instance,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_name: String,
    color_pipeline: wgpu::RenderPipeline,
    depth_pipeline: wgpu::RenderPipeline,
    shadow_pipeline: wgpu::RenderPipeline,
    /// shadow_pipeline for bare positions, and the buffers shapes pass through on their way to it
    shape_pipeline: wgpu::RenderPipeline,
    shape_bufs: Option<(wgpu::Buffer, wgpu::Buffer)>,
    /// where textures' texels pass through
    fill_buf: Option<wgpu::Buffer>,
    /// the tiles' vertices and indices
    arena: crate::arena::Arena,
    final_pipeline: wgpu::RenderPipeline,
    preview_pipeline: wgpu::RenderPipeline,
    /// live render view: where to write it (out_dir/preview.jpg; None = off) and when it was last written
    pub preview_path: Option<String>,
    preview_at: Option<std::time::Instant>,
    /// what the engine is on, for the live view's caption (e.g. "frame 3 · piece 1 / 2")
    pub preview_label: String,
    /// this frame's exposure x white balance, for the live view
    pub preview_gain: [f64; 3],
    /// the last live picture: shows where the current frame isn't drawn yet
    preview_last: Vec<u8>,
    /// lights one sub-frame's G-buffer (atmosphere.wgsl) and adds it into the frame
    light_pipeline: wgpu::RenderPipeline,
    light_layout: wgpu::BindGroupLayout,
    /// camera body: stage A (lens, exposure) into cam_a, stage B (sensor, encode) into the frame
    cam_a_pipeline: wgpu::RenderPipeline,
    cam_b_pipeline: wgpu::RenderPipeline,
    /// the camera's last stage into half floats (log and scene-linear output)
    cam_b16_pipeline: wgpu::RenderPipeline,
    final16: Option<wgpu::Texture>,
    cam_layout_b: wgpu::BindGroupLayout,
    cam_ubuf: wgpu::Buffer,
    cam_a: wgpu::Texture,
    /// view-axis distance per pixel (last sub-frame), for the lens blur
    view_z: wgpu::Texture,
    dof: Option<crate::dof::Dof>,
    water: Option<crate::water::Water>,
    /// the windows the app's model found (test, dev builds only)
    pub glass: Option<crate::glass::Glass>,
    /// the frame's glass, over its sub-frames: rg which way it faces (east, north), b how far it is known, a how much
    glass_acc: wgpu::Texture,
    /// stands in for the maps when there are none
    no_glass: wgpu::TextureView,
    precip: Option<crate::precip::Precip>,
    bolts: Option<crate::lightning::Bolts>,
    /// the app's particle seeds for the rain / snow (none = the engine's own)
    pub precip_seeds: Option<Vec<f32>>,
    /// the app's traffic (traffic.rs), drawn into the G-buffer after the tiles
    pub traffic: Option<crate::traffic::Traffic>,
    /// this frame's sub-frame cameras (camera-to-world), for the traffic
    pub sub_cams: Vec<DMat4>,
    pub clouds: crate::clouds::Clouds,
    glare: Option<crate::glare::Glare>,
    /// lens textures from the app, for the glare (set before the first frame)
    pub glare_assets: Option<crate::glare::GlareAssets>,
    /// transmittance, scattering, irradiance, higher-order scattering
    luts: [wgpu::Texture; 4],
    lut_sampler: wgpu::Sampler,
    atmos_buf: wgpu::Buffer,
    /// city-light maps: street light (rgba16f), bridges (rgba8), ground grid (rgba32f)
    city_views: [wgpu::TextureView; 5],
    star_pipeline: wgpu::RenderPipeline,
    /// sun-shadow depth maps (near, far cascade), SHADOW_SIZE square, reversed-Z ortho
    shadow_views: [wgpu::TextureView; 2],
    /// one instance per catalogue star: direction, colour x magnitude falloff (8 floats)
    stars: Option<(wgpu::Buffer, u32)>,
    tex_layout: wgpu::BindGroupLayout,
    one_tex_layout: wgpu::BindGroupLayout,
    cam_buf: wgpu::Buffer,
    cam_bind: wgpu::BindGroup,
    samplers: [wgpu::Sampler; 3],
    white: wgpu::Texture,
    pub width: u32,
    pub height: u32,
    accum: wgpu::Texture,
    final_tex: wgpu::Texture,
    frame_readback: wgpu::Buffer,
    targets: Option<Targets>,
    tiles: HashMap<u32, GpuTile>,
    pub gpu_bytes: u64,
    pub budget: u64,
    /// the card's real use, from Windows
    pub vram: Option<crate::vram::Vram>,
    /// GPU memory is the computer's own RAM (Apple Silicon, integrated GPUs): set by the job, so
    /// the GPU budget becomes what the memory guard's limit leaves after everything else
    pub unified: Option<std::sync::Arc<crate::guard::Guard>>,
    pub integrated: bool,
    pub uploaded_bytes: u64,
    /// bytes written since the GPU last caught up (their staging copies sit in RAM until then)
    pending: u64,
    /// uploads that hit a full card and were retried
    pub oom_retries: u64,
    /// times every tile was dropped to undo drift (see compact_if_drifted)
    pub compactions: u64,
    /// the card memory this process uses with no tiles on it (render targets, driver), bytes:
    /// read whenever we hold no tiles, and see without_tiles
    fixed: std::sync::atomic::AtomicU64,
    /// the lowest that has ever been read
    least: u64,
    pub draws: u64,
    clock: u64,
    /// world origin the camera matrices and tile offsets are relative to (f32 precision near the camera)
    origin: DVec3,
}

/// a tile vertex as decode.rs packs it: position, normal (two snorm16), uv. The shader unpacks the normal itself:
/// as Snorm16x2 it came with its halves swapped on Metal (naga 25), so every surface faced the wrong way
const TILE_ATTRS: [wgpu::VertexAttribute; 3] = wgpu::vertex_attr_array![0 => Float32x3, 1 => Uint32, 2 => Float32x2];

const SHADER: &str = r#"
struct Cam { vp: mat4x4<f32>, light: vec4<f32> }
@group(0) @binding(0) var<uniform> cam: Cam;
struct TilePc { offset: vec3<f32>, id: u32 }
var<push_constant> pc: TilePc;
@group(1) @binding(0) var tex: texture_2d<f32>;
@group(1) @binding(1) var smp: sampler;
struct VO { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>, @location(1) n: vec3<f32>, @location(2) @interpolate(flat) id: u32 }
fn oct_decode(e: vec2<f32>) -> vec3<f32> {
  var v = vec3<f32>(e, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let s = vec2<f32>(select(-1.0, 1.0, v.x >= 0.0), select(-1.0, 1.0, v.y >= 0.0));
    v = vec3<f32>((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) n: u32, @location(2) uv: vec2<f32>) -> VO {
  var o: VO;
  o.pos = cam.vp * vec4<f32>(p + pc.offset, 1.0);
  o.uv = uv;
  o.n = oct_decode(unpack2x16snorm(n));
  o.id = pc.id;
  return o;
}
@vertex fn vs_depth(@location(0) p: vec3<f32>) -> @builtin(position) vec4<f32> {
  return cam.vp * vec4<f32>(p + pc.offset, 1.0);
}
// G-buffer: albedo (linear), normal (tileset frame = ECEF; w 1 = present), tile id
struct FO { @location(0) c: vec4<f32>, @location(1) n: vec4<f32>, @location(2) id: u32 }
@fragment fn fs(i: VO) -> FO {
  var o: FO;
  o.c = vec4<f32>(textureSample(tex, smp, i.uv).rgb, 1.0);
  let l = length(i.n);
  o.n = select(vec4<f32>(0.0), vec4<f32>(i.n / l, 1.0), l > 0.0);
  o.id = i.id;
  return o;
}

struct AccumPc { offset: vec2<f32>, weight: f32, pad: f32 }
var<push_constant> apc: AccumPc;
@group(0) @binding(0) var src: texture_2d<f32>;
@vertex fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(i & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}
@fragment fn fs_final(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let c = textureLoad(src, vec2<i32>(floor(p.xy)), 0);
  return vec4<f32>(c.rgb, 1.0);
}
// live render view: the accumulation so far, shrunk (offset.x source pixels per pixel, 2x2
// taps), each pixel divided by the weight it has so far, at the camera's exposure and white
// balance (weight, offset.y and pad: green, and red and blue against green), with a plain
// highlight roll-off in place of the view transform
@fragment fn fs_preview(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let k = apc.offset.x;
  let d = vec2<i32>(textureDimensions(src)) - 1;
  var sum = vec4<f32>(0.0);
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      let q = (floor(p.xy) + (vec2<f32>(f32(i), f32(j)) + 0.5) * 0.5) * k;
      sum += textureLoad(src, clamp(vec2<i32>(q), vec2<i32>(0), d), 0);
    }
  }
  let a = sum.a * 0.25;
  if (a <= 1e-6) { return vec4<f32>(0.004, 0.004, 0.005, 0.0); } // not drawn yet
  let c = max(sum.rgb * 0.25 / a, vec3<f32>(0.0)) * apc.weight * vec3<f32>(apc.offset.y, 1.0, apc.pad);
  return vec4<f32>(c / (1.0 + c), 1.0);
}
"#;

pub fn halton(mut i: u32, b: u32) -> f64 {
    let (mut f, mut r) = (1.0, 0.0);
    while i > 0 {
        f /= b as f64;
        r += f * (i % b) as f64;
        i /= b;
    }
    r
}

/// sub-frame jitter in pixels
pub fn jitter(s: usize) -> (f64, f64) {
    (halton(s as u32 + 1, 2) - 0.5, halton(s as u32 + 1, 3) - 0.5)
}

/// reversed-Z, infinite far: depth = near / -z
/// what the lens shows at one moment: vertical field of view (radians; a zoom or focus breathing
/// changes it during the shot) and a tilt-shift lens's shift (three's projection elements 8 and 9)
#[derive(Clone, Copy, Debug)]
pub struct Lens {
    pub vfov: f64,
    pub shift: [f64; 2],
}

pub fn projection(lens: Lens, aspect: f64, near: f64) -> DMat4 {
    let f = 1.0 / (lens.vfov * 0.5).tan();
    DMat4::from_cols_array(&[f / aspect, 0.0, 0.0, 0.0, 0.0, f, 0.0, 0.0, lens.shift[0], lens.shift[1], 0.0, -1.0, 0.0, 0.0, near, 0.0])
}

/// clip-space crop from the full frame to a piece (with margin), plus a jitter in pixels
pub fn crop(r: &Rect, w: u32, h: u32, jitter: (f64, f64)) -> DMat4 {
    let (fw, fh) = (w as f64, h as f64);
    let (px0, py0) = (r.x as f64 - MARGIN as f64, r.y as f64 - MARGIN as f64);
    let (pw, ph) = ((r.w + 2 * MARGIN) as f64, (r.h + 2 * MARGIN) as f64);
    let sx = fw / pw;
    let sy = fh / ph;
    let mut tx = (fw - 2.0 * px0) / pw - 1.0;
    let mut ty = 1.0 - (fh - 2.0 * py0) / ph;
    tx += sx * (2.0 * jitter.0 / fw);
    ty -= sy * (2.0 * jitter.1 / fh);
    DMat4::from_cols_array(&[sx, 0.0, 0.0, 0.0, 0.0, sy, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, tx, ty, 0.0, 1.0])
}

/// the full view-projection of one sub-frame of a piece (world -> clip of the piece target)
pub fn sample_vp(piece: &Rect, w: u32, h: u32, lens: Lens, cam: &DMat4, s: usize) -> DMat4 {
    crop(piece, w, h, jitter(s)) * projection(lens, w as f64 / h as f64, 0.5) * cam.inverse()
}

fn padded_row(bytes: u32) -> u32 {
    bytes.div_ceil(256) * 256
}

impl Gpu {
    pub fn new(width: u32, height: u32, budget: u64) -> anyhow::Result<Gpu> {
        let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor { backends: wgpu::Backends::VULKAN | wgpu::Backends::DX12 | wgpu::Backends::METAL, ..Default::default() });
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions { power_preference: wgpu::PowerPreference::HighPerformance, force_fallback_adapter: false, compatible_surface: None }))?;
        let adapter_name = format!("{} ({:?})", adapter.get_info().name, adapter.get_info().backend);
        let integrated = adapter.get_info().device_type == wgpu::DeviceType::IntegratedGpu;
        let mut limits = adapter.limits();
        limits.max_push_constant_size = 128;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("dcl"),
            required_features: wgpu::Features::PUSH_CONSTANTS,
            required_limits: limits,
            memory_hints: wgpu::MemoryHints::Performance,
            ..Default::default()
        }))?;
        // a lost card can't be recovered here, and wgpu 25 deadlocked cleaning up after one
        // (PC 2026-12-11): end the job with a message straight away
        device.set_device_lost_callback(|reason, msg| {
            if reason != wgpu::DeviceLostReason::Destroyed {
                crate::engine::fatal(&format!("render stopped: the graphics card was lost ({reason:?}: {msg})"));
            }
        });
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("dcl"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
        let cam_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: None,
            entries: &[wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::VERTEX_FRAGMENT, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None }],
        });
        let tex_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: None,
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ],
        });
        let one_tex_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: None,
            entries: &[wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: false }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None }],
        });
        let pc_range = wgpu::PushConstantRange { stages: wgpu::ShaderStages::VERTEX, range: 0..16 };
        let color_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&cam_layout, &tex_layout], push_constant_ranges: &[pc_range.clone()] });
        let depth_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&cam_layout], push_constant_ranges: &[pc_range] });
        let full_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&one_tex_layout], push_constant_ranges: &[wgpu::PushConstantRange { stages: wgpu::ShaderStages::FRAGMENT, range: 0..16 }] });
        let depth_state = wgpu::DepthStencilState { format: wgpu::TextureFormat::Depth32Float, depth_write_enabled: true, depth_compare: wgpu::CompareFunction::Greater, stencil: Default::default(), bias: Default::default() };
        // only the fronts of surfaces, as in the app: loose scraps of the photo mesh showed their dark backs
        // on the streets (the shadow maps take both sides, also as in the app)
        let color_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("tiles"),
            layout: Some(&color_layout),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout { array_stride: VERTEX_SIZE as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &TILE_ATTRS }],
            },
            primitive: wgpu::PrimitiveState { cull_mode: Some(wgpu::Face::Back), ..Default::default() },
            depth_stencil: Some(depth_state.clone()),
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs"), compilation_options: Default::default(), targets: &[Some(wgpu::TextureFormat::Rgba16Float.into()), Some(wgpu::TextureFormat::Rgba16Float.into()), Some(wgpu::TextureFormat::R32Uint.into())] }),
            multiview: None,
            cache: None,
        });
        let depth_of = |cull: Option<wgpu::Face>, stride: usize| device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("tiles depth"),
            layout: Some(&depth_layout),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs_depth"),
                compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout { array_stride: stride as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &wgpu::vertex_attr_array![0 => Float32x3] }],
            },
            primitive: wgpu::PrimitiveState { cull_mode: cull, ..Default::default() },
            depth_stencil: Some(depth_state.clone()),
            multisample: Default::default(),
            fragment: None,
            multiview: None,
            cache: None,
        });
        let (depth_pipeline, shadow_pipeline, shape_pipeline) = (depth_of(Some(wgpu::Face::Back), VERTEX_SIZE), depth_of(None, VERTEX_SIZE), depth_of(None, 12));
        let add = wgpu::BlendState { color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add }, alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add } };
        let full = |entry: &str, format: wgpu::TextureFormat, blend: Option<wgpu::BlendState>| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: Some(&full_layout),
                vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_full"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(entry), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format, blend, write_mask: wgpu::ColorWrites::ALL })] }),
                multiview: None,
                cache: None,
            })
        };
        let final_pipeline = full("fs_final", wgpu::TextureFormat::Rgba8UnormSrgb, None);
        let preview_pipeline = full("fs_preview", wgpu::TextureFormat::Rgba8UnormSrgb, None);
        let clouds = crate::clouds::Clouds::new(&device, &queue);
        let (light_pipeline, star_pipeline, light_layout, luts, lut_sampler, atmos_buf) = Self::make_light(&device, &queue, add, &clouds.layout_light);
        let shadow_views = [0, 1].map(|_| device.create_texture(&wgpu::TextureDescriptor {
            label: Some("sun shadow"), size: wgpu::Extent3d { width: SHADOW_SIZE, height: SHADOW_SIZE, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Depth32Float, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
        }).create_view(&Default::default()));
        let city_views = [
            Self::city_tex(&device, &queue, 1, 1, wgpu::TextureFormat::Rgba16Float, &[0u8; 8]),
            Self::city_tex(&device, &queue, 1, 1, wgpu::TextureFormat::Rgba8Unorm, &[0u8; 4]),
            Self::city_tex(&device, &queue, 1, 1, wgpu::TextureFormat::Rgba32Float, &[0u8; 16]),
            Self::city_tex(&device, &queue, 1, 1, wgpu::TextureFormat::Rgba8Unorm, &[0u8; 4]),
            Self::city_tex(&device, &queue, 1, 1, wgpu::TextureFormat::Rgba8Unorm, &[0u8; 4]),
        ];
        let (cam_a_pipeline, cam_b_pipeline, cam_b16_pipeline, cam_layout_b, cam_ubuf) = Self::make_camera(&device);
        let cam_buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("cam"), size: std::mem::size_of::<CamUbo>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let cam_bind = device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &cam_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: cam_buf.as_entire_binding() }] });
        let mk_sampler = |mode: wgpu::AddressMode| device.create_sampler(&wgpu::SamplerDescriptor { address_mode_u: mode, address_mode_v: mode, mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, mipmap_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let samplers = [mk_sampler(wgpu::AddressMode::ClampToEdge), mk_sampler(wgpu::AddressMode::Repeat), mk_sampler(wgpu::AddressMode::MirrorRepeat)];
        let white = device.create_texture_with_data(&queue, &wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba8UnormSrgb, usage: wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[] }, Default::default(), &[200, 200, 200, 255]);
        let tex2d = |w: u32, h: u32, format: wgpu::TextureFormat, usage: wgpu::TextureUsages| device.create_texture(&wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format, usage, view_formats: &[] });
        let accum = tex2d(width, height, wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::COPY_DST);
        let final_tex = device.create_texture(&wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba8UnormSrgb, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC, view_formats: &[wgpu::TextureFormat::Rgba8Unorm] });
        let cam_a = tex2d(width, height, wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING);
        let view_z = tex2d(width, height, wgpu::TextureFormat::Rgba32Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC);
        let glass_acc = tex2d(width, height, wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING);
        let no_glass = Self::city_tex(&device, &queue, 1, 1, wgpu::TextureFormat::Rgba16Float, &[0u8; 8]);
        let frame_readback = device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (padded_row(width * 4) * height) as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false });
        Ok(Gpu {
            glass: None, glass_acc, no_glass,
            instance, device, queue, adapter_name, color_pipeline, depth_pipeline, shadow_pipeline, shape_pipeline, shape_bufs: None, fill_buf: None, arena: Default::default(), final_pipeline, preview_pipeline, preview_path: None, preview_at: None, preview_label: String::new(), preview_gain: [1.0; 3], preview_last: Vec::new(), light_pipeline, light_layout, cam_a_pipeline, cam_b_pipeline, cam_b16_pipeline, final16: None, cam_layout_b, cam_ubuf, cam_a, view_z, dof: None, water: None, precip: None, bolts: None, precip_seeds: None, traffic: None, sub_cams: vec![], clouds, glare: None, glare_assets: None, luts, lut_sampler, atmos_buf, city_views, star_pipeline, shadow_views, stars: None, tex_layout, one_tex_layout, cam_buf, cam_bind, samplers, white, width, height, accum, final_tex, frame_readback,
            targets: None, tiles: HashMap::new(), gpu_bytes: 0, budget, vram: crate::vram::Vram::new(), unified: None, integrated, uploaded_bytes: 0, pending: 0, oom_retries: 0, compactions: 0, least: 0, fixed: std::sync::atomic::AtomicU64::new(0), draws: 0, clock: 0, origin: DVec3::ZERO,
        })
    }

    /// uploaded with every image at least as fine as `need`
    pub fn has_at(&self, node: u32, need: &[u32]) -> bool {
        self.tiles.get(&node).is_some_and(|t| t.levels.len() == need.len() && t.levels.iter().zip(need).all(|(a, b)| a <= b))
    }

    pub fn drop_tile(&mut self, node: u32) {
        if let Some(t) = self.tiles.remove(&node) {
            self.gpu_bytes -= t.bytes;
            if let Some(r) = t.geometry { self.arena.give(r); }
        }
    }

    /// make room for `need` more bytes, never evicting tiles in `keep`
    /// evict tiles not in `keep` (oldest first) until `need` more bytes fit; false if they can't.
    /// Judged against the limit read once at the start: Windows reports the card's real use with a
    /// lag after tiles are freed, so re-reading it after evicting gives a limit that fell by as much
    /// as was freed, and every eviction looked like "does not fit" (PC run 2026-12-11: frame 0 split
    /// into 235 pieces, a piece with 814 tiles "did not fit" 3.3 GB).
    pub fn make_room(&mut self, need: u64, keep: &HashSet<u32>) -> bool {
        let limit = self.limit();
        if self.gpu_bytes + need <= limit {
            return true;
        }
        let mut v: Vec<(u64, u32)> = self.tiles.iter().filter(|(k, _)| !keep.contains(k)).map(|(k, t)| (t.last_used, *k)).collect();
        v.sort_unstable();
        let mut dropped = false;
        for (_, k) in v {
            if self.gpu_bytes + need <= limit {
                break;
            }
            self.drop_tile(k);
            dropped = true;
        }
        // wgpu frees dropped buffers and textures only once the GPU is done with them and
        // the device is polled: without this the card overfills and the driver spills to RAM
        if dropped {
            self.flush();
        }
        self.gpu_bytes + need <= limit
    }

    /// the budget in our own counted bytes: the job's budget, or less if Windows says the card's
    /// real use (driver padding and all) would go past 85% of what this process may use
    pub fn limit(&self) -> u64 {
        // Mac run 5, 2026-12-11: index 2.1 + decoded 4.0 (ram budget) + GPU 5.8 (of a 6 GB budget)
        // + ~2 GB else went past the 14.4 GB limit, because on Apple Silicon GPU memory is RAM.
        // So here the GPU gets what is left under 80% of the guard's limit (the guard holds at 85%)
        // after everything else the process holds, never more than the job's budget.
        if let Some(gd) = &self.unified {
            let own = gd.last.lock().0;
            let others = own.saturating_sub(self.gpu_bytes);
            let room = (gd.limit / 100 * 80).saturating_sub(others);
            return self.budget.min(room.max(256 << 20));
        }
        let Some((cur, avail)) = self.vram.as_ref().and_then(|v| v.query()) else { return self.budget };
        use std::sync::atomic::Ordering::Relaxed;
        if self.fixed.load(Relaxed) == 0 {
            self.fixed.store(cur, Relaxed);
        }
        // A fixed share of the card in our own counted bytes: 85% of what Windows allows, less what
        // the process holds with no tiles, over the driver's overhead per counted byte (measured
        // 1.24 with `--vram-test`, 2026-12-11; 1.3 used). NOT "what we hold + (allowed - Windows'
        // current figure)": the allocator keeps memory in big blocks, so freeing scattered tiles
        // barely lowers Windows' figure (1.27 GB freed -> 0.22 GB lower) though the space is reused
        // (1.2 GB new -> 0.13 GB higher); with that formula the limit fell to 66 MB while we held
        // ~2.5 GB, and frame 0 split without end. Real overflow is still caught: an upload that
        // runs out of memory drops tiles and retries, and compact_if_drifted resets fragmentation.
        let target = avail / 100 * 85;
        let fixed = self.fixed.load(Relaxed).min(target);
        self.budget.min(((target - fixed) * 10 / 13).saturating_sub(self.arena.slack()))
    }

    /// With no tiles on the card: remember what this process holds without them. Measured only once
    /// the card has caught up. (It used to be the highest reading ever taken with no tiles counted,
    /// often a moment after thousands were dropped and still taking room: 3.8 GB instead of 1.9 GB,
    /// so the tiles' share fell to 1.8 GB, and every frame started by dropping all of them.)
    pub fn note_fixed(&mut self) {
        if !self.tiles.is_empty() { return; }
        self.arena.clear();
        self.flush();
        // Windows' figure follows a release late: read until it has stopped falling
        let read = || self.vram.as_ref().and_then(|v| v.query()).map(|x| x.0);
        let Some(mut cur) = read() else { return };
        let mut still = 0;
        for _ in 0..40 {
            if still == 6 { break; }
            std::thread::sleep(std::time::Duration::from_millis(25));
            let now = read().unwrap_or(cur);
            if now < cur { still = 0; } else { still += 1; }
            cur = now.min(cur);
        }
        self.fixed.store(cur, std::sync::atomic::Ordering::Relaxed);
        self.least = if self.least == 0 { cur } else { self.least.min(cur) };
    }

    /// (this process's real use, what it may use) of the card's memory, MB
    /// this process's system memory used through the graphics driver, MB
    pub fn shared_mb(&self) -> u64 {
        self.vram.as_ref().map_or(0, |v| v.shared() >> 20)
    }

    pub fn vram_mb(&self) -> (u64, u64) {
        self.vram.as_ref().and_then(|v| v.query()).map_or((0, 0), |(c, b)| (c >> 20, b >> 20))
    }

    /// when the card's real use has drifted far above what our tiles take (freed memory left in
    /// scattered gaps the allocator can't hand back), drop every tile and start clean; reloading
    /// them from the RAM cache costs seconds, while the drift makes every later frame split into
    /// more and more pieces (measured 2026-12-10: 5-15 s frames grew to 25-185 s by frame 90)
    /// if the card's real use (Windows' figure) is past 85% of what this process may use, drop
    /// every tile not in `keep` and let the GPU free them. Run between pieces and uploads: within
    /// one frame the allocator's scattered gaps took real use to 10.4 GB of 6.7 GB allowed while
    /// our tiles counted 4.2 GB (PC run 2026-12-11), and past the allowance Windows starts moving
    /// GPU memory out to RAM (the path of the 14:08 blue screen, dxgmms2 HandleTrimWnf).
    pub fn relieve(&mut self, keep: &HashSet<u32>) -> bool {
        let Some((cur, avail)) = self.vram.as_ref().and_then(|v| v.query()) else { return false };
        if self.unified.is_some() || cur <= avail / 100 * 85 {
            return false;
        }
        let drop: Vec<u32> = self.tiles.keys().copied().filter(|k| !keep.contains(k)).collect();
        for k in drop {
            self.drop_tile(k);
        }
        self.flush();
        self.compactions += 1;
        true
    }

    pub fn compact_if_drifted(&mut self) -> bool {
        let Some((cur, _)) = self.vram.as_ref().and_then(|v| v.query()) else { return false };
        use std::sync::atomic::Ordering::Relaxed;
        let ours = self.gpu_bytes + self.arena.slack();
        self.fixed.store(without_tiles(self.fixed.load(Relaxed), self.least, cur, ours), Relaxed);
        let extra = cur.saturating_sub(ours + self.fixed.load(Relaxed));
        if extra < (1536 << 20).max(self.gpu_bytes) {
            return false;
        }
        self.tiles.clear();
        self.gpu_bytes = 0;
        self.note_fixed();
        self.compactions += 1;
        true
    }

    /// let the GPU catch up, so dropped resources and upload staging are really freed
    pub fn flush(&mut self) {
        self.queue.submit([]);
        let _ = self.device.poll(wgpu::PollType::Wait);
        self.pending = 0;
        if std::env::var_os("DCL_VRAM_TRACE").is_some() {
            let (c, a) = self.vram_mb();
            println!("vram trace: counted {} MB in {} tiles, real {} MB of {} MB", self.gpu_bytes >> 20, self.tiles.len(), c, a);
        }
    }

    /// upload a decoded tile; each image from `need[i]` (a level of its full chain) down. The
    /// images' texels are added to `fills`: `fill` them before anything is drawn or dropped.
    pub fn upload<'a>(&mut self, node: u32, d: &std::sync::Arc<Decoded>, chains: &[Option<&'a MipChain>], need: &[u32], fills: &mut Vec<Fill<'a>>) -> anyhow::Result<()> {
        for attempt in 0..4 {
            let (had, mark) = (fills.len(), self.arena.mark());
            self.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            self.device.push_error_scope(wgpu::ErrorFilter::Validation);
            self.upload_once(node, d, chains, need, fills);
            let v = pollster::block_on(self.device.pop_error_scope());
            let o = pollster::block_on(self.device.pop_error_scope());
            let Some(e) = o.or(v) else { return Ok(()) };
            // the card is full after all: drop this tile, free the oldest quarter and try again
            // (the others get their texels first: some of them may go)
            fills.truncate(had);
            self.fill(fills);
            self.drop_tile(node);
            self.arena.forget_since(mark);
            self.oom_retries += 1;
            eprintln!("GPU out of memory uploading a tile (attempt {}): {e}", attempt + 1);
            let mut v: Vec<(u64, u32)> = self.tiles.iter().map(|(k, t)| (t.last_used, *k)).collect();
            v.sort_unstable();
            for (_, k) in v.iter().take(v.len() / 4 + 1) {
                self.drop_tile(*k);
            }
            self.flush();
        }
        // a frame with a hole in the city must not be saved: the job starts again at this frame with an empty card (main.rs)
        Err(CardFull.into())
    }

    /// Copies the contents of many tiles in one go, through one buffer. (A write per buffer, texture
    /// and level made a buffer of its own for each: a dense city has 100,000s of them a frame.)
    pub fn fill(&mut self, fills: &mut Vec<Fill>) {
        const ROOM: u64 = 64 << 20;
        let mut at = 0;
        while at < fills.len() {
            let (mut end, mut total, mut offs) = (at, 0u64, Vec::new());
            while end < fills.len() && (end == at || total + fills[end].size() <= ROOM) {
                offs.push(total);
                total += fills[end].size();
                end += 1;
            }
            let part = &fills[at..end];
            at = end;
            if !self.fill_buf.as_ref().is_some_and(|b| b.size() >= total) {
                self.fill_buf = Some(self.device.create_buffer(&wgpu::BufferDescriptor { label: Some("texels"), size: total.max(ROOM), usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }));
            }
            let buf = self.fill_buf.as_ref().unwrap();
            {
                let mut view = self.queue.write_buffer_with(buf, 0, std::num::NonZeroU64::new(total).unwrap()).expect("no memory for the pictures' texels");
                let mut rest: &mut [u8] = &mut view;
                let mut parts = Vec::with_capacity(part.len());
                for f in part {
                    let (a, b) = rest.split_at_mut(f.size() as usize);
                    parts.push((f, a));
                    rest = b;
                }
                use rayon::prelude::*;
                parts.into_par_iter().with_min_len(8).for_each(|(f, out)| f.write(out));
            }
            let mut enc = self.device.create_command_encoder(&Default::default());
            for (f, off) in part.iter().zip(&offs) {
                match f {
                    Fill::Texels { tex, mip, w, h, .. } => enc.copy_buffer_to_texture(
                        wgpu::TexelCopyBufferInfo { buffer: buf, layout: wgpu::TexelCopyBufferLayout { offset: *off, bytes_per_row: Some(padded_row(w * 4)), rows_per_image: Some(*h) } },
                        wgpu::TexelCopyTextureInfo { texture: tex, mip_level: *mip, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                        wgpu::Extent3d { width: *w, height: *h, depth_or_array_layers: 1 },
                    ),
                    Fill::Geometry { buf: to, at, len, .. } => enc.copy_buffer_to_buffer(buf, *off, to, *at, *len),
                }
            }
            self.queue.submit([enc.finish()]);
            self.pending += total;
            if self.pending > 256 << 20 { self.flush(); }
        }
        fills.clear();
    }

    fn upload_once<'a>(&mut self, node: u32, d: &std::sync::Arc<Decoded>, chains: &[Option<&'a MipChain>], need: &[u32], fills: &mut Vec<Fill<'a>>) {
        self.drop_tile(node);
        let mut bytes = 0u64;
        let mut textures = Vec::with_capacity(chains.len());
        let mut views = Vec::with_capacity(chains.len());
        let mut levels = Vec::with_capacity(chains.len());
        for (i, c) in chains.iter().enumerate() {
            match c {
                Some(c) => {
                    let skip = need.get(i).copied().unwrap_or(0).saturating_sub(c.base).min(c.levels.len() as u32 - 1) as usize;
                    let (w, h) = ((c.w >> skip).max(1), (c.h >> skip).max(1));
                    let lv = &c.levels[skip..];
                    let t = self.device.create_texture(&wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: lv.len() as u32, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba8UnormSrgb, usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST, view_formats: &[] });
                    for (m, px) in lv.iter().enumerate() {
                        fills.push(Fill::Texels { tex: t.clone(), mip: m as u32, w: (w >> m).max(1), h: (h >> m).max(1), px });
                    }
                    bytes += texture_room(lv.iter().map(|px| px.len() as u64).sum());
                    levels.push(c.base + skip as u32);
                    views.push(Some(t.create_view(&Default::default())));
                    textures.push(t);
                }
                None => {
                    levels.push(0);
                    views.push(None);
                }
            }
        }
        let white_view = self.white.create_view(&Default::default());
        let mut prims = Vec::with_capacity(d.prims.len());
        let len: u64 = d.prims.iter().filter(|p| !p.indices.is_empty()).map(|p| (p.vertices.len() + p.indices.len() * 4) as u64).sum();
        let device = &self.device;
        let geometry = (len > 0).then(|| self.arena.take(len, |size| device.create_buffer(&wgpu::BufferDescriptor { label: Some("tiles"), size, usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false })));
        bytes += len;
        let mut vert = geometry.map_or(0, |r| r.at) / VERTEX_SIZE as u64;
        let mut idx = geometry.map_or(0, |r| r.at) / 4 + d.prims.iter().filter(|p| !p.indices.is_empty()).map(|p| p.vertices.len() as u64).sum::<u64>() / 4;
        if let Some(r) = &geometry { fills.push(Fill::Geometry { buf: self.arena.buffer(r).clone(), at: r.at, len, tile: d.clone() }); }
        for p in &d.prims {
            if p.indices.is_empty() {
                continue;
            }
            let view = p.image.and_then(|i| views.get(i).and_then(|v| v.as_ref())).unwrap_or(&white_view);
            let wrap = p.wrap[0].min(2) as usize;
            let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.tex_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(view) }, wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.samplers[wrap]) }] });
            let end = idx + p.indices.len() as u64;
            prims.push(GpuPrim { buf: self.arena.buffer(geometry.as_ref().unwrap()).clone(), vert: vert as i32, idx: idx as u32..end as u32, bind });
            vert += (p.vertices.len() / VERTEX_SIZE) as u64;
            idx = end;
        }
        self.gpu_bytes += bytes;
        self.uploaded_bytes += bytes;
        self.pending += bytes;
        if self.pending > 256 << 20 {
            self.flush();
        }
        self.tiles.insert(node, GpuTile { prims, _textures: textures, geometry, center: d.center, bytes, last_used: self.clock, levels });
    }

    /// start a frame: clear the accumulation; matrices and offsets are relative to `origin` from here on
    pub fn begin_frame(&mut self, origin: DVec3) {
        self.origin = origin;
        let mut enc = self.device.create_command_encoder(&Default::default());
        let v = self.accum.create_view(&Default::default());
        let gv = self.glass_acc.create_view(&Default::default());
        let clear = |view| Some(wgpu::RenderPassColorAttachment { view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } });
        enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[clear(&v), clear(&gv)], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        self.queue.submit([enc.finish()]);
    }

    fn ensure_targets(&mut self, pw: u32, ph: u32) {
        if self.targets.as_ref().is_some_and(|t| t.w >= pw && t.h >= ph) {
            return;
        }
        let (w, h) = (pw.max(self.targets.as_ref().map_or(0, |t| t.w)), ph.max(self.targets.as_ref().map_or(0, |t| t.h)));
        let mk = |format: wgpu::TextureFormat, usage: wgpu::TextureUsages| self.device.create_texture(&wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format, usage, view_formats: &[] });
        self.targets = Some(Targets {
            w,
            h,
            color: mk(wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING),
            normal: mk(wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING),
            id: mk(wgpu::TextureFormat::R32Uint, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC),
            depth: mk(wgpu::TextureFormat::Depth32Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::TEXTURE_BINDING),
            readback: self.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (padded_row(w * 4) * h) as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false }),
        });
    }

    #[allow(clippy::type_complexity)]
    fn make_light(device: &wgpu::Device, queue: &wgpu::Queue, add: wgpu::BlendState, clouds_layout: &wgpu::BindGroupLayout) -> (wgpu::RenderPipeline, wgpu::RenderPipeline, wgpu::BindGroupLayout, [wgpu::Texture; 4], wgpu::Sampler, wgpu::Buffer) {
        use wgpu::util::DeviceExt;
        let src = format!("{ATMOS_SHADER}\n{}\n{}\n{}", crate::clouds::COMMON, crate::clouds::GROUND, crate::clouds::LIGHT);
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("atmosphere"), source: wgpu::ShaderSource::Wgsl(src.into()) });
        let frag = wgpu::ShaderStages::FRAGMENT;
        let t2 = |b: u32, filterable: bool| wgpu::BindGroupLayoutEntry { binding: b, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None };
        let t3 = |b: u32| wgpu::BindGroupLayoutEntry { binding: b, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D3, multisampled: false }, count: None };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("light"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: frag | wgpu::ShaderStages::VERTEX, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                t2(1, false),
                t2(2, false),
                wgpu::BindGroupLayoutEntry { binding: 3, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Depth, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 4, visibility: frag, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
                t2(5, true),
                t3(6),
                t2(7, true),
                t2(9, true),
                t2(10, true),
                t2(11, false),
                t2(14, true),
                t2(15, true),
                t2(16, false),
                t2(17, false),
                t3(8),
                wgpu::BindGroupLayoutEntry { binding: 12, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Depth, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 13, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Depth, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout, clouds_layout], push_constant_ranges: &[] });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("light"),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_light"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_light"), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: Some(add), write_mask: wgpu::ColorWrites::ALL }), Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba32Float, blend: None, write_mask: wgpu::ColorWrites::ALL }), Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: Some(add), write_mask: wgpu::ColorWrites::ALL })] }),
            multiview: None,
            cache: None,
        });
        let star_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("stars"),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_star"), compilation_options: Default::default(), buffers: &[wgpu::VertexBufferLayout {
                array_stride: 32, step_mode: wgpu::VertexStepMode::Instance,
                attributes: &wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4],
            }] },
            primitive: wgpu::PrimitiveState { topology: wgpu::PrimitiveTopology::TriangleStrip, ..Default::default() },
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_star"), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: Some(add), write_mask: wgpu::ColorWrites::ALL })] }),
            multiview: None,
            cache: None,
        });
        let lut = |w: u32, h: u32, d: u32, bytes: &[u8]| device.create_texture_with_data(queue, &wgpu::TextureDescriptor {
            label: Some("lut"),
            size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: d },
            mip_level_count: 1,
            sample_count: 1,
            dimension: if d > 1 { wgpu::TextureDimension::D3 } else { wgpu::TextureDimension::D2 },
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        }, wgpu::util::TextureDataOrder::LayerMajor, bytes);
        let luts = [lut(256, 64, 1, LUT_TRANSMITTANCE), lut(256, 128, 32, LUT_SCATTERING), lut(64, 16, 1, LUT_IRRADIANCE), lut(256, 128, 32, LUT_HIGHER_ORDER)];
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor { address_mode_u: wgpu::AddressMode::ClampToEdge, address_mode_v: wgpu::AddressMode::ClampToEdge, address_mode_w: wgpu::AddressMode::ClampToEdge, mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("atmos"), size: std::mem::size_of::<AtmosUbo>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        (pipeline, star_pipeline, layout, luts, sampler, buf)
    }

    fn make_camera(device: &wgpu::Device) -> (wgpu::RenderPipeline, wgpu::RenderPipeline, wgpu::RenderPipeline, wgpu::BindGroupLayout, wgpu::Buffer) {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("camera"), source: wgpu::ShaderSource::Wgsl(CAMERA_SHADER.into()) });
        let frag = wgpu::ShaderStages::FRAGMENT;
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("camera"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: frag, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: frag, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout], push_constant_ranges: &[] });
        let mk = |entry: &str, format: wgpu::TextureFormat| device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(entry),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_cam"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(entry), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format, blend: None, write_mask: wgpu::ColorWrites::ALL })] }),
            multiview: None,
            cache: None,
        });
        let a = mk("fs_stage_a", wgpu::TextureFormat::Rgba16Float);
        let b = mk("fs_stage_b", wgpu::TextureFormat::Rgba8Unorm);
        let b16 = mk("fs_stage_b", wgpu::TextureFormat::Rgba16Float);
        let buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("camera"), size: std::mem::size_of::<CamU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        (a, b, b16, layout, buf)
    }

    /// run the camera body over the frame's accumulation into the final frame
    fn camera_passes(&mut self, enc: &mut wgpu::CommandEncoder, c: &CameraFrame, out16: bool) {
        // water was applied to accum already (apply_water); then lens blur -> glare -> camera
        let base = unsafe { &*(&self.accum as *const wgpu::Texture) };
        let blurred = if let Some(d) = c.dof.as_ref() {
            if self.dof.is_none() {
                self.dof = Some(crate::dof::Dof::new(&self.device, self.width, self.height));
            }
            let av = base.create_view(&Default::default());
            let zv = self.view_z.create_view(&Default::default());
            self.dof.as_mut().unwrap().run(&self.device, &self.queue, enc, &av, &zv, d);
            true
        } else {
            false
        };
        let (w, h) = (self.width as f32, self.height as f32);
        let g = c.gamut;
        let u = CamU {
            a0: [c.exposure as f32, w / h, c.distortion as f32, c.mumps as f32],
            a1: [c.ca as f32, c.vignette as f32, c.lens_contrast as f32, c.halation as f32],
            wb: [c.wb[0] as f32, c.wb[1] as f32, c.wb[2] as f32, c.diff_blur as f32],
            a2: [c.rs_skew[0] as f32, c.rs_skew[1] as f32, 1.0 / w, 1.0 / h],
            g0: [g[0] as f32, g[1] as f32, g[2] as f32, if c.lens_fill > 0.0 { c.lens_fill as f32 } else { 1.0 }],
            g1: [g[3] as f32, g[4] as f32, g[5] as f32, 0.0],
            g2: [g[6] as f32, g[7] as f32, g[8] as f32, 0.0],
            b0: [c.grain as f32, (w / 2400.0).max(1.0), c.sharpen as f32, c.time as f32],
            b1: [c.dynamic_range as f32, c.mode as f32, c.curve as f32, c.transform as f32],
            b2: [c.medium as f32, if c.mode == 0 { 1.0 } else { 0.0 }, w, h],
            b3: c.codec.map_or([0.0; 4], |k| [1.0, k.comp as f32, k.nr as f32, k.sharp as f32]),
            // macroblocks are 8 px at the camera's native width (Effects.tsx)
            b4: c.codec.map_or([0.0; 4], |k| {
                let native = if k.comp > 0.7 { 1280.0 } else if k.comp > 0.4 { 1920.0 } else { 3840.0 };
                [k.c420 as f32, k.punch as f32, (8.0 * w / native).round().max(4.0), 0.0]
            }),
            look: std::array::from_fn(|i| std::array::from_fn(|k| c.look.get(i * 4 + k).copied().unwrap_or(0.0))),
        };
        self.queue.write_buffer(&self.cam_ubuf, 0, bytemuck::bytes_of(&u));
        let smp = self.device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let bind = |src: &wgpu::Texture| {
            let v = src.create_view(&Default::default());
            self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.cam_layout_b, entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.cam_ubuf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&v) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&smp) },
            ] })
        };
        let glared = if let Some(gf) = c.glare.as_ref() {
            if self.glare.is_none() {
                let empty = crate::glare::GlareAssets { psfs: vec![], dirt: None, drops: None };
                self.glare = Some(crate::glare::Glare::new(&self.device, &self.queue, self.width, self.height, self.glare_assets.as_ref().unwrap_or(&empty)));
            }
            let src = if blurred { &self.dof.as_ref().unwrap().out } else { base };
            let sv = src.create_view(&Default::default());
            self.glare.as_ref().unwrap().run(&self.device, &self.queue, enc, &sv, gf);
            true
        } else {
            false
        };
        let src_a = if glared { &self.glare.as_ref().unwrap().out } else if blurred { &self.dof.as_ref().unwrap().out } else { base };
        let (ba, bb) = (bind(src_a), bind(&self.cam_a));
        let av = self.cam_a.create_view(&Default::default());
        let fv = if out16 {
            self.final16.as_ref().unwrap().create_view(&Default::default())
        } else {
            self.final_tex.create_view(&wgpu::TextureViewDescriptor { format: Some(wgpu::TextureFormat::Rgba8Unorm), ..Default::default() })
        };
        let pb = if out16 { &self.cam_b16_pipeline } else { &self.cam_b_pipeline };
        for (view, pipe, b) in [(&av, &self.cam_a_pipeline, &ba), (&fv, pb, &bb)] {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(pipe);
            rp.set_bind_group(0, b, &[]);
            rp.draw(0..3, 0..1);
        }
    }

    fn city_tex(device: &wgpu::Device, queue: &wgpu::Queue, w: u32, h: u32, format: wgpu::TextureFormat, data: &[u8]) -> wgpu::TextureView {
        use wgpu::util::DeviceExt;
        let t = device.create_texture_with_data(queue, &wgpu::TextureDescriptor {
            label: Some("city"), size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format, usage: wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
        }, wgpu::util::TextureDataOrder::LayerMajor, data);
        t.create_view(&Default::default())
    }

    /// takram's star catalogue (stars.bin: 10 bytes per star: int16 xyz, uint8 magnitude, uint8 rgb)
    pub fn set_stars(&mut self, data: &[u8]) {
        use wgpu::util::DeviceExt;
        let n = data.len() / 10;
        let mut v: Vec<f32> = Vec::with_capacity(n * 8);
        let (vx, vy) = (10f64.powf(2.0 / 2.5), 10f64.powf(-8.0 / 2.5));
        for i in 0..n {
            let b = &data[i * 10..i * 10 + 10];
            let c = |k: usize| (i16::from_le_bytes([b[k], b[k + 1]]) as f32 / 32767.0).max(-1.0);
            let m = -2.0 + 10.0 * (b[6] as f64 / 255.0);
            let f = ((10f64.powf(-m / 2.5) - vy) / (vx - vy)).clamp(0.0, 1.0) as f32;
            v.extend_from_slice(&[c(0), c(2), c(4), 0.0, b[7] as f32 / 255.0 * f, b[8] as f32 / 255.0 * f, b[9] as f32 / 255.0 * f, 0.0]);
        }
        let buf = self.device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("stars"), contents: bytemuck::cast_slice(&v), usage: wgpu::BufferUsages::VERTEX });
        self.stars = Some((buf, n as u32));
    }

    /// the app's street-light, bridge and ground maps (rows bottom-up, as WebGL reads them)
    pub fn set_city_maps(&mut self, light: (&[u8], u32, u32), bridge: (&[u8], u32, u32), ground: (&[u8], u32, u32), water: Option<(&[u8], u32, u32)>, road: Option<(&[u8], u32, u32)>) {
        let water = match water {
            Some(w) => Self::city_tex(&self.device, &self.queue, w.1, w.2, wgpu::TextureFormat::Rgba8Unorm, w.0),
            None => Self::city_tex(&self.device, &self.queue, 1, 1, wgpu::TextureFormat::Rgba8Unorm, &[0u8; 4]),
        };
        self.city_views = [
            Self::city_tex(&self.device, &self.queue, light.1, light.2, wgpu::TextureFormat::Rgba16Float, light.0),
            Self::city_tex(&self.device, &self.queue, bridge.1, bridge.2, wgpu::TextureFormat::Rgba8Unorm, bridge.0),
            Self::city_tex(&self.device, &self.queue, ground.1, ground.2, wgpu::TextureFormat::Rgba32Float, ground.0),
            water,
            match road {
                Some(w) => Self::city_tex(&self.device, &self.queue, w.1, w.2, wgpu::TextureFormat::Rgba8Unorm, w.0),
                None => Self::city_tex(&self.device, &self.queue, 1, 1, wgpu::TextureFormat::Rgba8Unorm, &[0u8; 4]),
            },
        ];
    }

    fn light_bind(&self, color: &wgpu::TextureView, normal: &wgpu::TextureView, depth: &wgpu::TextureView, marks: &[wgpu::TextureView; 2]) -> wgpu::BindGroup {
        let v: Vec<wgpu::TextureView> = self.luts.iter().map(|t| t.create_view(&Default::default())).collect();
        fn tv(b: u32, view: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> { wgpu::BindGroupEntry { binding: b, resource: wgpu::BindingResource::TextureView(view) } }
        self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.light_layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.atmos_buf.as_entire_binding() },
                tv(1, color),
                tv(2, normal),
                tv(3, depth),
                wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::Sampler(&self.lut_sampler) },
                tv(5, &v[0]),
                tv(6, &v[1]),
                tv(7, &v[2]),
                tv(8, &v[3]),
                tv(9, &self.city_views[0]),
                tv(10, &self.city_views[1]),
                tv(11, &self.city_views[2]),
                tv(14, &self.city_views[3]),
                tv(15, &self.city_views[4]),
                tv(12, &self.shadow_views[0]),
                tv(13, &self.shadow_views[1]),
                tv(16, &marks[0]),
                tv(17, &marks[1]),
            ],
        })
    }

    /// one sub-frame's lighting uniforms; `vp` from sample_vp (world -> piece clip), `cam` the
    /// sub-frame's camera position (tileset frame = ECEF metres)
    pub fn origin(&self) -> DVec3 { self.origin }

    fn set_atmos(&self, piece: &Rect, vp: &DMat4, cam: DVec3, a: &AtmosFrame, weight: f32, slice: usize) {
        let rel = *vp * DMat4::from_translation(self.origin);
        let f4 = |v: DVec3, w: f64| [v.x as f32, v.y as f32, v.z as f32, w as f32];
        let c = &a.city;
        // the snow's noise frame: anchored to a fixed 0.1 degree cell (geocentric lat of the camera, rounded), as the app
        let len = cam.length().max(1.0);
        let (lat, lon) = ((cam.z / len).asin().to_degrees(), cam.y.atan2(cam.x).to_degrees());
        let snow_anchor = crate::engine::geodetic_to_ecef((lon * 10.0).round() / 10.0, (lat * 10.0).round() / 10.0, 0.0);
        let snow_enu = crate::engine::enu_at(snow_anchor);
        let ubo = AtmosUbo {
            inv_vp: rel.inverse().as_mat4().to_cols_array(),
            origin: f4(self.origin, 0.0),
            cam_rel: f4(cam - self.origin, a.pre_exposure),
            sun: f4(a.sun.normalize_or_zero(), if a.sun_disc { 1.0 } else { 0.0 }),
            moon: f4(a.moon.normalize_or_zero(), a.moon_radius),
            alt_corr: f4(a.alt_corr, a.geo_err),
            radii: f4(DVec3::new(6378137.0, 6378137.0, 6356752.314245179), a.albedo_scale),
            misc: [(0.004675f64).cos() as f32, a.lunar_scale as f32, weight, if a.unlit { 1.0 } else { 0.0 }],
            piece: [piece.x as f32 - MARGIN as f32, piece.y as f32 - MARGIN as f32, (piece.w + 2 * MARGIN) as f32, (piece.h + 2 * MARGIN) as f32],
            // rows of the world -> ENU rotation = the ENU axes
            enu0: f4(c.enu_rot[0], 0.0),
            enu1: f4(c.enu_rot[1], 0.0),
            enu2: f4(c.enu_rot[2], 0.0),
            enu_rel: f4(c.enu_origin - self.origin, if c.has_map { 1.0 } else { 0.0 }),
            c0: [c.k as f32, c.urban as f32, c.urban_far as f32, c.street_on as f32],
            c1: [c.occupancy as f32, c.beta as f32, c.sky_glow as f32, c.px_angle as f32],
            c2: [c.pat_off[0] as f32, c.pat_off[1] as f32, c.minor_radius as f32, c.map_half as f32],
            c3: [c.ground_z as f32, if c.ground_on { 1.0 } else { 0.0 }, c.frame_h as f32, u8::from(a.glass_reflections) as f32],
            glow: [c.glow[0] as f32, c.glow[1] as f32, c.glow[2] as f32, c.water_z[1] as f32],
            fill: [c.fill[0] as f32, c.fill[1] as f32, c.fill[2] as f32, c.water_z[0] as f32],
            vp: rel.as_mat4().to_cols_array(),
            inner: [piece.x as f32, piece.y as f32, piece.w as f32, piece.h as f32],
            star0: f4(a.stars.map(|r| r[0]).unwrap_or(DVec3::X), 0.0),
            star1: f4(a.stars.map(|r| r[1]).unwrap_or(DVec3::Y), 0.0),
            star2: f4(a.stars.map(|r| r[2]).unwrap_or(DVec3::Z), 0.0),
            star_k: [if a.stars.is_some() { a.star_k as f32 } else { 0.0 }, a.star_px as f32, 0.0, 0.0],
            sh_view0: a.shadow.map(|s| (s.view[0] * DMat4::from_translation(self.origin)).as_mat4().to_cols_array()).unwrap_or([0.0; 16]),
            sh_view1: a.shadow.map(|s| (s.view[1] * DMat4::from_translation(self.origin)).as_mat4().to_cols_array()).unwrap_or([0.0; 16]),
            sh: a.shadow.map(|s| [s.radius[0] as f32, s.radius[1] as f32, 1.0 / SHADOW_SIZE as f32, s.on as f32]).unwrap_or([1.0, 1.0, 1.0 / SHADOW_SIZE as f32, 0.0]),
            sh_far: a.shadow.map(|s| [s.far[0] as f32, s.far[1] as f32, 1.0, 0.0]).unwrap_or([2.0, 2.0, 1.0, 0.0]),
            sh_shift: a.shadow.map(|s| s.shift.map(|x| x as f32)).unwrap_or([0.0; 4]),
            // light shafts: at least 16 marches per frame between the sub-frames (one alone is grainy;
            // the app smooths them over time)
            cloud: [slice as f32, (16.0 * weight).ceil().clamp(1.0, 16.0), 0.0, 0.0],
            snow: [a.snow as f32, a.px_angle as f32, a.bounce[0] as f32, a.bounce[1] as f32],
            snow0: f4(snow_enu[0], 0.0),
            snow1: f4(snow_enu[1], 0.0),
            snow2: f4(snow_enu[2], 0.0),
            snow_rel: f4(snow_anchor - self.origin, 0.0),
            flash0: { let f = a.flash[slice.min(31)]; [f[0], f[1], f[2], f[3]] },
            flash1: { let f = a.flash[slice.min(31)]; [f[4], f[5], f[6], 0.0] },
            up: f4(crate::engine::enu_at(cam)[2], 0.0),
            glass: [u8::from(a.glass_found && self.glass.is_some()) as f32, a.glass_far as f32, self.glass.as_ref().map_or(1e9, |g| g.reach.min(1e9)) as f32, 0.0],
        };
        self.queue.write_buffer(&self.atmos_buf, 0, bytemuck::bytes_of(&ubo));
    }

    /// mark these tiles used now (eviction goes oldest first)
    fn touch(&mut self, draw: &[u32]) {
        let clock = self.clock;
        for id in draw {
            if let Some(t) = self.tiles.get_mut(id) {
                t.last_used = clock;
            }
        }
    }

    /// record the draws for these tiles straight into a render pass (depth-only or full).
    /// No render bundles: wgpu 25.0.2 never frees them (its RenderBundle has no Drop, so
    /// render_bundle_drop is never called), and each kept its draw list plus every tile buffer it
    /// referenced alive - Mac run 7, 2026-12-11: +2 bundles and ~12 MB per piece, which with the
    /// leaked tile buffers pushed a 4K Tokyo frame past the 14.4 GB limit.
    fn record(&self, rp: &mut wgpu::RenderPass<'_>, draw: &[u32], depth_only: bool) -> u64 {
        self.record_with(rp, draw, depth_only, if depth_only { &self.depth_pipeline } else { &self.color_pipeline })
    }

    fn record_with(&self, rp: &mut wgpu::RenderPass<'_>, draw: &[u32], depth_only: bool, pipeline: &wgpu::RenderPipeline) -> u64 {
        rp.set_pipeline(pipeline);
        rp.set_bind_group(0, &self.cam_bind, &[]);
        let origin = self.origin;
        let mut n = 0u64;
        // tiles that arrived together share a block: it is bound once for all of them
        let mut block = None;
        for id in draw {
            let Some(t) = self.tiles.get(id) else { continue };
            let o = (t.center - origin).as_vec3();
            let pc = TilePc { offset: [o.x, o.y, o.z], id: id + 1 };
            rp.set_push_constants(wgpu::ShaderStages::VERTEX, 0, bytemuck::bytes_of(&pc));
            for p in &t.prims {
                if !depth_only {
                    rp.set_bind_group(1, &p.bind, &[]);
                }
                if block != Some(&p.buf) {
                    rp.set_vertex_buffer(0, p.buf.slice(..));
                    rp.set_index_buffer(p.buf.slice(..), wgpu::IndexFormat::Uint32);
                    block = Some(&p.buf);
                }
                rp.draw_indexed(p.idx.clone(), p.vert, 0..1);
                n += 1;
            }
        }
        n
    }

    fn set_camera(&self, vp: &DMat4, light: DVec3) {
        let rel = (*vp * DMat4::from_translation(self.origin)).as_mat4();
        let l = light.normalize();
        self.queue.write_buffer(&self.cam_buf, 0, bytemuck::bytes_of(&CamUbo { vp: rel.to_cols_array(), light: [l.x as f32, l.y as f32, l.z as f32, 0.0] }));
    }

    /// read back the piece's depth or id target (pw x ph) as 32-bit values, row by row
    fn read_target(&self, piece_w: u32, piece_h: u32, depth: bool, mut each_row: impl FnMut(u32, &[u8])) {
        let t = self.targets.as_ref().unwrap();
        let row = padded_row(piece_w * 4);
        let mut enc = self.device.create_command_encoder(&Default::default());
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture: if depth { &t.depth } else { &t.id }, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: if depth { wgpu::TextureAspect::DepthOnly } else { wgpu::TextureAspect::All } },
            wgpu::TexelCopyBufferInfo { buffer: &t.readback, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(piece_h) } },
            wgpu::Extent3d { width: piece_w, height: piece_h, depth_or_array_layers: 1 },
        );
        self.queue.submit([enc.finish()]);
        let slice = t.readback.slice(..(row * piece_h) as u64);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        self.wait();
        {
            let data = slice.get_mapped_range();
            for y in 0..piece_h {
                let o = (y * row) as usize;
                each_row(y, &data[o..o + (piece_w * 4) as usize]);
            }
        }
        t.readback.unmap();
    }

    /// depth of `draw` alone for each sub-frame (`vps` from sample_vp), handed back one sub-frame at a time
    pub fn depth_samples(&mut self, piece: &Rect, draw: &[u32], vps: &[DMat4], mut each: impl FnMut(usize, Vec<f32>)) {
        self.clock += 1;
        let (pw, ph) = (piece.w + 2 * MARGIN, piece.h + 2 * MARGIN);
        self.ensure_targets(pw, ph);
        self.touch(draw);
        let mut n_draws = 0u64;
        let depth = self.targets.as_ref().unwrap().depth.create_view(&Default::default());
        for (s, vp) in vps.iter().enumerate() {
            self.set_camera(vp, DVec3::Z);
            let mut enc = self.device.create_command_encoder(&Default::default());
            {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: None,
                    color_attachments: &[],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &depth, depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(0.0), store: wgpu::StoreOp::Store }), stencil_ops: None }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                });
                rp.set_viewport(0.0, 0.0, pw as f32, ph as f32, 0.0, 1.0);
                n_draws += self.record(&mut rp, draw, true);
            }
            self.queue.submit([enc.finish()]);
            let mut d = vec![0f32; (pw * ph) as usize];
            self.read_target(pw, ph, true, |y, row| d[(y * pw) as usize..((y + 1) * pw) as usize].copy_from_slice(bytemuck::cast_slice(row)));
            each(s, d);
        }
        self.draws += n_draws;
    }

    /// draw every sub-frame of one piece in full and add them into the frame; returns the tiles
    /// seen (front-most at some pixel) in the sub-frames listed in `id_samples`
    pub fn render_piece(&mut self, piece: &Rect, draw: &[u32], vps: &[DMat4], cams: &[DVec3], atmos: &AtmosFrame, id_samples: &[usize]) -> HashSet<u32> {
        self.clock += 1;
        let (pw, ph) = (piece.w + 2 * MARGIN, piece.h + 2 * MARGIN);
        self.ensure_targets(pw, ph);
        self.touch(draw);
        let mut n_draws = 0u64;
        let (color, normal, id, depth) = { let t = self.targets.as_ref().unwrap(); (t.color.create_view(&Default::default()), t.normal.create_view(&Default::default()), t.id.create_view(&Default::default()), t.depth.create_view(&Default::default())) };
        let accum_view = self.accum.create_view(&Default::default());
        let vz_view = self.view_z.create_view(&Default::default());
        let glass = atmos.glass_found && self.glass.is_some();
        let marks = if glass {
            let (tw, th) = self.targets.as_ref().map(|t| (t.w, t.h)).unwrap();
            self.glass.as_mut().unwrap().views(&self.device, tw, th)
        } else { [self.no_glass.clone(), self.no_glass.clone()] };
        let glass_view = self.glass_acc.create_view(&Default::default());
        let light_bind = self.light_bind(&color, &normal, &depth, &marks);
        let clouds_bind = self.clouds.light_bind(&self.device);
        let n = vps.len() as u32;
        let mut seen = HashSet::new();
        for (s, vp) in vps.iter().enumerate() {
            self.set_camera(vp, DVec3::Z);
            self.set_atmos(piece, vp, cams[s], atmos, 1.0 / n as f32, s);
            if let Some(t) = self.traffic.as_ref().filter(|t| t.has_draws(s)) {
                let c = self.sub_cams.get(s).copied().unwrap_or(DMat4::IDENTITY);
                let rot = glam::DMat3::from_mat4(c).transpose();
                t.set_sub(&self.queue, s, &(*vp * DMat4::from_translation(self.origin)), cams[s] - self.origin, &DMat4::from_mat3(rot));
            }
            let mut enc = self.device.create_command_encoder(&Default::default());
            {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: None,
                    color_attachments: &[
                        Some(wgpu::RenderPassColorAttachment { view: &color, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } }),
                        Some(wgpu::RenderPassColorAttachment { view: &normal, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } }),
                        Some(wgpu::RenderPassColorAttachment { view: &id, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } }),
                    ],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &depth, depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(0.0), store: wgpu::StoreOp::Store }), stencil_ops: None }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                });
                rp.set_viewport(0.0, 0.0, pw as f32, ph as f32, 0.0, 1.0);
                n_draws += self.record(&mut rp, draw, false);
                if let Some(t) = self.traffic.as_ref().filter(|t| t.has_draws(s)) {
                    n_draws += t.draw(&mut rp, s);
                }
            }
            if let (true, Some(gl)) = (glass, self.glass.as_ref()) {
                gl.draw(&self.device, &self.queue, &mut enc, &(*vp * DMat4::from_translation(self.origin)), cams[s], self.origin, atmos.px_angle, pw, ph, &depth, &normal);
            }
            {
                let add_to = |view| Some(wgpu::RenderPassColorAttachment { view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } });
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[add_to(&accum_view), add_to(&vz_view), add_to(&glass_view)], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
                rp.set_viewport(piece.x as f32, piece.y as f32, piece.w as f32, piece.h as f32, 0.0, 1.0);
                rp.set_pipeline(&self.light_pipeline);
                rp.set_bind_group(0, &light_bind, &[]);
                rp.set_bind_group(1, &clouds_bind, &[]);
                rp.draw(0..3, 0..1);
            }
            if let (Some(t), false) = (self.traffic.as_ref().filter(|t| t.has_beams(s)), atmos.unlit) {
                t.draw_beams(&self.device, &self.queue, &mut enc, s, &accum_view, [&color, &normal, &depth], [piece.x, piece.y, piece.w, piece.h], MARGIN, (atmos.pre_exposure / n as f64) as f32);
            }
            if let (Some((buf, ns)), Some(_)) = (&self.stars, atmos.stars) {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &accum_view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
                rp.set_viewport(piece.x as f32, piece.y as f32, piece.w as f32, piece.h as f32, 0.0, 1.0);
                rp.set_pipeline(&self.star_pipeline);
                rp.set_bind_group(0, &light_bind, &[]);
                rp.set_bind_group(1, &clouds_bind, &[]);
                rp.set_vertex_buffer(0, buf.slice(..));
                rp.draw(0..4, 0..*ns);
            }
            self.queue.submit([enc.finish()]);
            self.maybe_preview(&format!("sub-frame {} / {}", s + 1, n));
            if id_samples.contains(&s) {
                let mut last = 0u32;
                self.read_target(pw, ph, false, |_, row| {
                    for v in bytemuck::cast_slice::<u8, u32>(row) {
                        if *v != 0 && *v != last {
                            seen.insert(*v - 1);
                            last = *v;
                        }
                    }
                });
            }
        }
        self.draws += n_draws;
        seen
    }

    /// probe: clear a depth + id target for one piece
    pub fn probe_clear(&mut self, piece: &Rect) {
        let (pw, ph) = (piece.w + 2 * MARGIN, piece.h + 2 * MARGIN);
        self.ensure_targets(pw, ph);
        let (color, normal, id, depth) = { let t = self.targets.as_ref().unwrap(); (t.color.create_view(&Default::default()), t.normal.create_view(&Default::default()), t.id.create_view(&Default::default()), t.depth.create_view(&Default::default())) };
        let mut enc = self.device.create_command_encoder(&Default::default());
        enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: None,
            color_attachments: &[
                Some(wgpu::RenderPassColorAttachment { view: &color, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } }),
                Some(wgpu::RenderPassColorAttachment { view: &normal, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } }),
                Some(wgpu::RenderPassColorAttachment { view: &id, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } }),
            ],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &depth, depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(0.0), store: wgpu::StoreOp::Store }), stencil_ops: None }),
            timestamp_writes: None,
            occlusion_query_set: None,
        });
        self.queue.submit([enc.finish()]);
    }

    /// probe: draw more tiles (one camera) on top of what the probe target holds
    pub fn probe_draw(&mut self, piece: &Rect, draw: &[u32], vp: &DMat4) {
        self.clock += 1;
        let (pw, ph) = (piece.w + 2 * MARGIN, piece.h + 2 * MARGIN);
        self.touch(draw);
        let mut n_draws = 0u64;
        let (color, normal, id, depth) = { let t = self.targets.as_ref().unwrap(); (t.color.create_view(&Default::default()), t.normal.create_view(&Default::default()), t.id.create_view(&Default::default()), t.depth.create_view(&Default::default())) };
        self.set_camera(vp, DVec3::Z);
        let mut enc = self.device.create_command_encoder(&Default::default());
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment { view: &color, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } }),
                Some(wgpu::RenderPassColorAttachment { view: &normal, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } }),
                    Some(wgpu::RenderPassColorAttachment { view: &id, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } }),
                ],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &depth, depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store }), stencil_ops: None }),
                timestamp_writes: None,
                occlusion_query_set: None,
            });
            rp.set_viewport(0.0, 0.0, pw as f32, ph as f32, 0.0, 1.0);
            n_draws += self.record(&mut rp, draw, false);
        }
        self.queue.submit([enc.finish()]);
        self.draws += n_draws;
    }

    pub fn has_tile(&self, node: u32) -> bool { self.tiles.contains_key(&node) }

    /// sun shadow: clear cascade k (depth 0 = nothing between the texel and the sun)
    pub fn shadow_clear(&mut self, k: usize) {
        let mut enc = self.device.create_command_encoder(&Default::default());
        enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[], depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &self.shadow_views[k], depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(0.0), store: wgpu::StoreOp::Store }), stencil_ops: None }), timestamp_writes: None, occlusion_query_set: None });
        self.queue.submit([enc.finish()]);
    }

    /// sun shadow: draw more tiles into cascade k (vp: tileset frame -> its ortho clip)
    pub fn shadow_draw(&mut self, k: usize, draw: &[u32], vp: &DMat4) {
        self.clock += 1;
        self.touch(draw);
        self.set_camera(vp, DVec3::Z);
        let mut enc = self.device.create_command_encoder(&Default::default());
        let n;
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[], depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &self.shadow_views[k], depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store }), stencil_ops: None }), timestamp_writes: None, occlusion_query_set: None });
            rp.set_viewport(0.0, 0.0, SHADOW_SIZE as f32, SHADOW_SIZE as f32, 0.0, 1.0);
            n = self.record_with(&mut rp, draw, true, &self.shadow_pipeline);
        }
        self.queue.submit([enc.finish()]);
        self.draws += n;
    }

    /// sun shadow: draw tiles into cascade k from their shapes alone. They pass through one pair of
    /// buffers, filled and drawn in turns: two buffers and a write each for every tile cost more
    /// than drawing them.
    pub fn shadow_shapes(&mut self, k: usize, shapes: &[std::sync::Arc<crate::decode::Shape>], vp: &DMat4) {
        const ROOM: u64 = 32 << 20;
        self.set_camera(vp, DVec3::Z);
        let mut at = 0;
        while at < shapes.len() {
            // as many as fit (one that is bigger than the room gets buffers of its own size)
            let (mut nv, mut ni, mut end) = (0u64, 0u64, at);
            while end < shapes.len() {
                let (v, i) = (shapes[end].pos.len() as u64 * 12, shapes[end].count() as u64 * 4);
                if end > at && (nv + v > ROOM || ni + i > ROOM) { break; }
                nv += v;
                ni += i;
                end += 1;
            }
            let part = &shapes[at..end];
            at = end;
            if ni == 0 { continue; }
            let fits = |b: &(wgpu::Buffer, wgpu::Buffer)| b.0.size() >= nv && b.1.size() >= ni;
            if !self.shape_bufs.as_ref().is_some_and(fits) {
                let make = |size: u64, usage: wgpu::BufferUsages| self.device.create_buffer(&wgpu::BufferDescriptor { label: Some("shapes"), size: size.max(ROOM), usage: usage | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
                self.shape_bufs = Some((make(nv, wgpu::BufferUsages::VERTEX), make(ni, wgpu::BufferUsages::INDEX)));
            }
            let mut draws = Vec::with_capacity(part.len());
            let (vb, ib) = self.shape_bufs.as_ref().unwrap();
            {
                let mut vv = self.queue.write_buffer_with(vb, 0, std::num::NonZeroU64::new(nv).unwrap()).unwrap();
                let mut iv = self.queue.write_buffer_with(ib, 0, std::num::NonZeroU64::new(ni).unwrap()).unwrap();
                let (mut v0, mut i0) = (0usize, 0usize);
                for s in part {
                    let pb: &[u8] = bytemuck::cast_slice(&s.pos);
                    vv[v0 * 12..v0 * 12 + pb.len()].copy_from_slice(pb);
                    let out = &mut iv[i0 * 4..(i0 + s.count()) * 4];
                    if s.idx32.is_empty() {
                        for (o, i) in out.chunks_exact_mut(4).zip(&s.idx16) { o.copy_from_slice(&(*i as u32).to_le_bytes()); }
                    } else {
                        out.copy_from_slice(bytemuck::cast_slice(&s.idx32));
                    }
                    draws.push(((s.center - self.origin).as_vec3(), i0 as u32..(i0 + s.count()) as u32, v0 as i32));
                    v0 += s.pos.len();
                    i0 += s.count();
                }
            }
            let mut enc = self.device.create_command_encoder(&Default::default());
            {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[], depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &self.shadow_views[k], depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store }), stencil_ops: None }), timestamp_writes: None, occlusion_query_set: None });
                rp.set_viewport(0.0, 0.0, SHADOW_SIZE as f32, SHADOW_SIZE as f32, 0.0, 1.0);
                rp.set_pipeline(&self.shape_pipeline);
                rp.set_bind_group(0, &self.cam_bind, &[]);
                rp.set_vertex_buffer(0, vb.slice(..));
                rp.set_index_buffer(ib.slice(..), wgpu::IndexFormat::Uint32);
                for (o, range, base) in &draws {
                    if range.is_empty() { continue; }
                    rp.set_push_constants(wgpu::ShaderStages::VERTEX, 0, bytemuck::bytes_of(&TilePc { offset: [o.x, o.y, o.z], id: 0 }));
                    rp.draw_indexed(range.clone(), *base, 0..1);
                }
            }
            self.queue.submit([enc.finish()]);
            self.draws += draws.len() as u64;
            // the copies' staging memory goes back once the card has caught up
            self.pending += nv + ni;
            if self.pending > 256 << 20 { self.flush(); }
        }
    }

    /// probe: the depth so far
    pub fn probe_depth(&self, piece: &Rect) -> Vec<f32> {
        let (pw, ph) = (piece.w + 2 * MARGIN, piece.h + 2 * MARGIN);
        let mut d = vec![0f32; (pw * ph) as usize];
        self.read_target(pw, ph, true, |y, row| d[(y * pw) as usize..((y + 1) * pw) as usize].copy_from_slice(bytemuck::cast_slice(row)));
        d
    }

    /// probe: the tiles front-most somewhere
    pub fn probe_ids(&self, piece: &Rect) -> HashSet<u32> {
        let (pw, ph) = (piece.w + 2 * MARGIN, piece.h + 2 * MARGIN);
        let mut seen = HashSet::new();
        let mut last = 0u32;
        self.read_target(pw, ph, false, |_, row| {
            for v in bytemuck::cast_slice::<u8, u32>(row) {
                if *v != 0 && *v != last {
                    seen.insert(*v - 1);
                    last = *v;
                }
            }
        });
        seen
    }

    /// wait for the GPU (for honest timings)
    /// wgpu's live resources (kept by us / allocated slots): finds leaks in wgpu's own bookkeeping
    pub fn resource_report(&self) -> String {
        let Some(r) = self.instance.generate_report() else { return "wgpu report n/a".into() };
        let h = r.hub_report();
        let f = |x: &wgpu::wgc::registry::RegistryReport| format!("{}/{}", x.num_kept_from_user, x.num_allocated);
        format!("wgpu kept/allocated: buffers {} textures {} views {} bind groups {} bundles {} cmd buffers {}", f(&h.buffers), f(&h.textures), f(&h.texture_views), f(&h.bind_groups), f(&h.render_bundles), f(&h.command_buffers))
    }

    pub fn tile_count(&self) -> usize {
        self.tiles.len()
    }

    /// the live view without waiting for its next turn (a frame is complete)
    pub fn preview_now(&mut self) {
        self.preview_at = None;
        self.maybe_preview("done");
    }

    /// Live render view: at most twice a second, the frame so far shrunk to 640 px wide, written
    /// as preview.jpg (via a temporary file) with the stage in preview.txt, for the app to show.
    /// Costs a small GPU pass and a 1 MB readback.
    pub fn maybe_preview(&mut self, stage: &str) {
        let Some(path) = self.preview_path.clone() else { return };
        if self.preview_at.is_some_and(|t| t.elapsed().as_secs_f64() < 0.5) { return; }
        self.preview_at = Some(std::time::Instant::now());
        let pw = 640u32.min(self.width);
        let ph = ((self.height as f64 * pw as f64 / self.width as f64).round() as u32).max(1);
        let tex = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("preview"), size: wgpu::Extent3d { width: pw, height: ph, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba8UnormSrgb, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC, view_formats: &[],
        });
        let gain = self.preview_gain.map(|g| if g > 0.0 { g } else { 1.0 });
        let row = padded_row(pw * 4);
        let buf = self.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (row * ph) as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false });
        let accum_view = self.accum.create_view(&Default::default());
        let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.one_tex_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&accum_view) }] });
        let tv = tex.create_view(&Default::default());
        let mut enc = self.device.create_command_encoder(&Default::default());
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &tv, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(&self.preview_pipeline);
            rp.set_bind_group(0, &bind, &[]);
            rp.set_push_constants(wgpu::ShaderStages::FRAGMENT, 0, bytemuck::bytes_of(&AccumPc { offset: [self.width as f32 / pw as f32, (gain[0] / gain[1]) as f32], weight: gain[1] as f32, _pad: (gain[2] / gain[1]) as f32 }));
            rp.draw(0..3, 0..1);
        }
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture: &tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            wgpu::TexelCopyBufferInfo { buffer: &buf, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(ph) } },
            wgpu::Extent3d { width: pw, height: ph, depth_or_array_layers: 1 },
        );
        self.queue.submit([enc.finish()]);
        let slice = buf.slice(..);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        self.wait();
        let mut rgb = Vec::with_capacity((pw * ph * 3) as usize);
        {
            let data = slice.get_mapped_range();
            for y in 0..ph {
                let o = (y * row) as usize;
                for px in data[o..o + (pw * 4) as usize].chunks_exact(4) {
                    let at = rgb.len();
                    match self.preview_last.get(at..at + 3) {
                        Some(last) if px[3] < 128 => rgb.extend_from_slice(last),
                        _ => rgb.extend_from_slice(&px[..3]),
                    }
                }
            }
        }
        buf.unmap();
        self.preview_last.clone_from(&rgb);
        let at = self.clock;
        let stage = if self.preview_label.is_empty() { stage.to_string() } else { format!("{} · {stage}", self.preview_label) };
        // encode and write off the render thread
        std::thread::spawn(move || {
            let tmp = format!("{path}.{at}.tmp");
            let ok = std::fs::File::create(&tmp).ok().and_then(|f| {
                let mut w = std::io::BufWriter::new(f);
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut w, 80).encode(&rgb, pw, ph, image::ExtendedColorType::Rgb8).ok()
            });
            if ok.is_some() {
                let _ = std::fs::rename(&tmp, &path);
                let _ = std::fs::write(format!("{path}.txt"), stage);
            }
        });
    }

    pub fn wait(&self) {
        let _ = self.device.poll(wgpu::PollType::Wait);
    }

    /// the frame's linear radiance before any camera processing: RGBA f16, rows top to bottom
    pub fn read_accum(&self) -> Vec<u8> {
        self.read_f16(&self.accum)
    }

    /// Distance along the view axis (m, 1e9 for sky) at w x h points, row 0 at the bottom: what
    /// the app's labels test against (annotations.ts DepthMap, from DofPass.distanceMap, which
    /// point-samples the depth buffer at each small pixel's centre). From the last sub-frame.
    pub fn read_label_depth(&self, w: u32, h: u32) -> Vec<f32> {
        let raw = self.read_f16_like(&self.view_z, 16);
        let (sw, sh) = (self.width as usize, self.height as usize);
        let mut out = Vec::with_capacity((w * h) as usize);
        for y in 0..h as usize {
            // row 0 at the bottom; the texture's rows go top-down
            let sy = sh - 1 - (((y as f64 + 0.5) * sh as f64 / h as f64) as usize).min(sh - 1);
            for x in 0..w as usize {
                let sx = (((x as f64 + 0.5) * sw as f64 / w as f64) as usize).min(sw - 1);
                let o = (sy * sw + sx) * 16;
                out.push(f32::from_le_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]));
            }
        }
        out
    }

    /// debug: glare alone over an RGBA f16 frame (rows top-down); returns its output the same way
    pub fn debug_glare(&mut self, frame: &[u8], gf: &crate::glare::GlareFrame) -> Vec<u8> {
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: &self.accum, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            frame,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(self.width * 8), rows_per_image: Some(self.height) },
            wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 },
        );
        let empty = crate::glare::GlareAssets { psfs: vec![], dirt: None, drops: None };
        let g = crate::glare::Glare::new(&self.device, &self.queue, self.width, self.height, self.glare_assets.as_ref().unwrap_or(&empty));
        let mut enc = self.device.create_command_encoder(&Default::default());
        let av = self.accum.create_view(&Default::default());
        g.run(&self.device, &self.queue, &mut enc, &av, gf);
        self.queue.submit([enc.finish()]);
        self.read_f16(&g.out)
    }

    fn read_f16(&self, tex: &wgpu::Texture) -> Vec<u8> {
        self.read_f16_like(tex, 8)
    }

    /// a full-size texture's texels, rows packed (bpp bytes per texel)
    fn read_f16_like(&self, tex: &wgpu::Texture, bpp: u32) -> Vec<u8> {
        let row = padded_row(self.width * bpp);
        let buf = self.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (row * self.height) as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false });
        let mut enc = self.device.create_command_encoder(&Default::default());
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture: tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            wgpu::TexelCopyBufferInfo { buffer: &buf, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(self.height) } },
            wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 },
        );
        self.queue.submit([enc.finish()]);
        let slice = buf.slice(..);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        self.wait();
        let mut out = Vec::with_capacity((self.width * self.height * bpp) as usize);
        {
            let data = slice.get_mapped_range();
            for y in 0..self.height {
                let o = (y * row) as usize;
                out.extend_from_slice(&data[o..o + (self.width * bpp) as usize]);
            }
        }
        buf.unmap();
        out
    }

    /// the finished frame as RGBA half floats (rows top-down): the camera's log or scene-linear
    /// encoding (mode 1) for 16-bit and EXR output
    pub fn read_frame16(&mut self, camera: &CameraFrame) -> Vec<u8> {
        if self.final16.is_none() {
            self.final16 = Some(self.device.create_texture(&wgpu::TextureDescriptor { label: Some("final16"), size: wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba16Float, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC, view_formats: &[] }));
        }
        let mut enc = self.device.create_command_encoder(&Default::default());
        self.camera_passes(&mut enc, camera, true);
        self.queue.submit([enc.finish()]);
        let t = unsafe { &*(self.final16.as_ref().unwrap() as *const wgpu::Texture) };
        self.read_f16(t)
    }

    /// the finished frame as RGBA8 (sRGB)
    /// live water on the averaged frame (the app runs it before pre-exposure; it is linear in
    /// the colour, so on the pre-exposed frame with the sun scaled to match); result back in accum
    pub fn apply_water(&mut self, wu: &crate::water::WaterU) {
        if self.water.is_none() {
            self.water = Some(crate::water::Water::new(&self.device, self.width, self.height, &self.clouds.layout_light));
        }
        let mut enc = self.device.create_command_encoder(&Default::default());
        let av = self.accum.create_view(&Default::default());
        let zv = self.view_z.create_view(&Default::default());
        let w = self.water.as_ref().unwrap();
        let cb = self.clouds.light_bind(&self.device);
        let gv = self.glass_acc.create_view(&Default::default());
        let mirror = self.glass.as_ref().and_then(|g| g.mirror.as_ref()).unwrap_or(&self.no_glass);
        w.run(&self.device, &self.queue, &mut enc, &av, &zv, &gv, mirror, &self.city_views[3], &self.shadow_views[0], &self.shadow_views[1], &cb, wu);
        enc.copy_texture_to_texture(w.out.as_image_copy(), self.accum.as_image_copy(), wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 });
        self.queue.submit([enc.finish()]);
    }

    /// lightning channels added into the averaged frame (after the water), `scale` = cdUnits x pre-exposure
    pub fn apply_bolts(&mut self, verts: &[f32], lens: Lens, time: f64, scale: f64) {
        if verts.is_empty() { return; }
        if self.bolts.is_none() { self.bolts = Some(crate::lightning::Bolts::new(&self.device, self.width, self.height)); }
        let mut enc = self.device.create_command_encoder(&Default::default());
        let av = self.accum.create_view(&Default::default());
        let zv = self.view_z.create_view(&Default::default());
        self.bolts.as_ref().unwrap().run(&self.device, &self.queue, &mut enc, &av, &zv, verts, lens, self.width, self.height, time, scale);
        self.queue.submit([enc.finish()]);
    }

    /// rain / falling snow over the averaged frame (after the water), `cam` the last sub-frame camera
    /// the app's SkyTrafficPass: aircraft / vehicle lights and contrails of every sub-frame
    pub fn apply_sky_traffic(&mut self, lenses: &[Lens], sun: DVec3, pre_exposure: f32) {
        let Some(t) = self.traffic.as_mut() else { return };
        if t.sky.is_none() { t.sky = Some(crate::traffic::SkyTraffic::new(&self.device, self.width, self.height)); }
        let t = self.traffic.as_ref().unwrap();
        let (w, h) = (self.width, self.height);
        let vps: Vec<DMat4> = self.sub_cams.iter().enumerate().map(|(s, c)| {
            let j = jitter(s);
            let proj = projection(lenses[s.min(lenses.len() - 1)], w as f64 / h as f64, 0.5);
            DMat4::from_translation(DVec3::new(2.0 * j.0 / w as f64, -2.0 * j.1 / h as f64, 0.0)) * proj * c.inverse()
        }).collect();
        if vps.is_empty() { return; }
        let av = self.accum.create_view(&Default::default());
        let zv = self.view_z.create_view(&Default::default());
        let sky = t.sky.as_ref().unwrap();
        if sky.run(&self.device, &self.queue, &av, &zv, &t.sky_samples(), &vps, &self.sub_cams, self.origin, sun, lenses[lenses.len() / 2].vfov, pre_exposure, w, h) {
            let mut enc = self.device.create_command_encoder(&Default::default());
            enc.copy_texture_to_texture(sky.out.as_image_copy(), self.accum.as_image_copy(), wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 });
            self.queue.submit([enc.finish()]);
        }
    }

    pub fn apply_precip(&mut self, p: &crate::precip::PrecipJob, cam: &DMat4, lens: Lens) {
        if self.precip.is_none() {
            self.precip = Some(crate::precip::Precip::new(&self.device, self.width, self.height, self.precip_seeds.as_deref()));
        }
        let mut enc = self.device.create_command_encoder(&Default::default());
        let av = self.accum.create_view(&Default::default());
        let zv = self.view_z.create_view(&Default::default());
        let (w, h) = (self.width, self.height);
        let pr = self.precip.as_mut().unwrap();
        pr.run(&self.device, &self.queue, &mut enc, &av, &zv, cam, lens, w, h, p);
        enc.copy_texture_to_texture(pr.out.as_image_copy(), self.accum.as_image_copy(), wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 });
        self.queue.submit([enc.finish()]);
    }

    pub fn read_frame(&mut self, camera: Option<&CameraFrame>) -> Vec<u8> {
        let accum_view = self.accum.create_view(&Default::default());
        let final_view = self.final_tex.create_view(&Default::default());
        let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.one_tex_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&accum_view) }] });
        let row = padded_row(self.width * 4);
        let mut enc = self.device.create_command_encoder(&Default::default());
        if let Some(c) = camera {
            self.camera_passes(&mut enc, c, false);
        } else {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &final_view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(&self.final_pipeline);
            rp.set_bind_group(0, &bind, &[]);
            rp.set_push_constants(wgpu::ShaderStages::FRAGMENT, 0, bytemuck::bytes_of(&AccumPc { offset: [0.0; 2], weight: 1.0, _pad: 0.0 }));
            rp.draw(0..3, 0..1);
        }
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture: &self.final_tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            wgpu::TexelCopyBufferInfo { buffer: &self.frame_readback, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(self.height) } },
            wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 },
        );
        self.queue.submit([enc.finish()]);
        let slice = self.frame_readback.slice(..);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        self.wait();
        let mut out = Vec::with_capacity((self.width * self.height * 4) as usize);
        {
            let data = slice.get_mapped_range();
            for y in 0..self.height {
                let o = (y * row) as usize;
                out.extend_from_slice(&data[o..o + (self.width * 4) as usize]);
            }
        }
        self.frame_readback.unmap();
        out
    }
}

/// `dcl-engine --vram-test`: does freeing scattered GPU resources give memory back to Windows,
/// and is freed space reused by new resources? (2026-12-11: the engine's limit, read from
/// Windows' figure, collapsed to 66 MB while our own tiles held ~2.5 GB.)
pub fn vram_test() -> anyhow::Result<()> {
    let g = Gpu::new(256, 256, 6000 << 20)?;
    let q = |what: &str, counted: u64| {
        let (c, a) = g.vram_mb();
        println!("{what:<44} counted {:>5} MB | Windows: this process {:>5} MB of {:>5} MB allowed", counted >> 20, c, a);
    };
    let mut seed = 12345u64;
    let mut rnd = move |lo: u64, hi: u64| { seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); lo + (seed >> 33) % (hi - lo) };
    enum R { B(wgpu::Buffer, u64), T(wgpu::Texture, u64) }
    let mut alloc = |g: &Gpu, total: u64, out: &mut Vec<R>| {
        let mut sum = 0;
        while sum < total {
            if rnd(0, 2) == 0 {
                let size = rnd(100 << 10, 3 << 20) & !3;
                let b = g.device.create_buffer(&wgpu::BufferDescriptor { label: None, size, usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
                g.queue.write_buffer(&b, 0, &vec![1u8; size as usize]);
                sum += size;
                out.push(R::B(b, size));
            } else {
                let s = 1u32 << rnd(8, 11);
                let t = g.device.create_texture(&wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: s, height: s, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba8UnormSrgb, usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST, view_formats: &[] });
                let bytes = s as u64 * s as u64 * 4;
                g.queue.write_texture(wgpu::TexelCopyTextureInfo { texture: &t, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All }, &vec![1u8; bytes as usize], wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(s * 4), rows_per_image: None }, wgpu::Extent3d { width: s, height: s, depth_or_array_layers: 1 });
                sum += bytes;
                out.push(R::T(t, bytes));
            }
        }
        g.queue.submit([]);
        let _ = g.device.poll(wgpu::PollType::Wait);
    };
    let size = |r: &R| match r { R::B(_, s) | R::T(_, s) => *s };
    let kill = |r: R| match r { R::B(b, _) => b.destroy(), R::T(t, _) => t.destroy() };
    let flush = |g: &Gpu| { g.queue.submit([]); let _ = g.device.poll(wgpu::PollType::Wait); std::thread::sleep(std::time::Duration::from_millis(500)); };
    q("start", 0);
    let mut live = Vec::new();
    alloc(&g, 2500 << 20, &mut live);
    flush(&g);
    q("1. made 2.5 GB of tile-sized resources", live.iter().map(size).sum());
    let (mut keep, mut gone) = (Vec::new(), 0u64);
    for (i, r) in live.into_iter().enumerate() {
        if i % 2 == 0 { gone += size(&r); kill(r); } else { keep.push(r); }
    }
    flush(&g);
    q(&format!("2. destroyed every other one ({} MB)", gone >> 20), keep.iter().map(size).sum());
    alloc(&g, 1200 << 20, &mut keep);
    flush(&g);
    q("3. made 1.2 GB more", keep.iter().map(size).sum());
    for r in keep.drain(..) { kill(r); }
    flush(&g);
    q("4. destroyed everything", 0);
    alloc(&g, 1000 << 20, &mut keep);
    flush(&g);
    q("5. made 1 GB again", keep.iter().map(size).sum());
    Ok(())
}

/// What the process holds on the card without its tiles: the last reading, unless it can't be that much
/// (`cur`: all it holds now, `ours`: the tiles' part of that as we count it, always a little under the real one).
/// One reading came too early and said 3.6 GB instead of 1.1 GB: the tiles had less than half their room, and
/// every frame of the hours that followed was drawn in 13 pieces instead of 4.
fn without_tiles(last: u64, least: u64, cur: u64, ours: u64) -> u64 {
    last.min(cur.saturating_sub(ours)).max(least.min(last))
}

#[cfg(test)]
mod room_tests {
    use super::without_tiles;

    #[test]
    fn a_reading_that_came_too_early_is_corrected() {
        // the numbers of the 4-hour test, MB: 3621 read at frame 56, then 1711 of tiles and 3751 in all
        assert_eq!(without_tiles(3621, 1150, 3751, 1711), 2040);
        // a right one stays
        assert_eq!(without_tiles(1150, 1150, 5576, 3527), 1150);
        // never under what has been seen with no tiles, also when Windows moved some of them out
        assert_eq!(without_tiles(1300, 1150, 2000, 3000), 1150);
        // not read yet
        assert_eq!(without_tiles(0, 0, 2000, 1500), 0);
    }
}

#[cfg(test)]
mod shader_tests {
    /// the shaders parse and validate (they are otherwise only checked when a render loads them)
    fn check(name: &str, src: &str) {
        use wgpu::naga;
        let m = naga::front::wgsl::parse_str(src).unwrap_or_else(|e| panic!("{name}: {}", e.emit_to_string(src)));
        naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all())
            .validate(&m)
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
    }
    /// (needs a graphics card, so only by hand: cargo test --release upload_speed -- --ignored --nocapture)
    #[test]
    #[ignore]
    fn upload_speed() {
        use crate::decode::{Decoded, Image, MipChain, Prim};
        let mut g = super::Gpu::new(640, 360, 2 << 30).unwrap();
        let chain = || { let (mut w, mut levels) = (256u32, Vec::new()); loop { levels.push(vec![(w % 251) as u8; (w * w * 4) as usize]); if w == 1 { break; } w /= 2; } MipChain { base: 0, w: 256, h: 256, levels } };
        let chains: Vec<MipChain> = (0..256).map(|_| chain()).collect();
        let tile = std::sync::Arc::new(Decoded { center: glam::DVec3::ZERO, prims: vec![Prim { vertices: vec![0; 24 * 600], indices: vec![0; 1800], image: Some(0), wrap: [1, 1] }], images: vec![Image { bytes: Vec::new(), w: 256, h: 256, texel_m: 0.1 }], copyright: String::new(), ram_bytes: 0 });
        for round in 0..3 {
            let t = std::time::Instant::now();
            for k in 0..8u32 {
                let mut fills = Vec::new();
                for (i, c) in chains.iter().enumerate() { g.upload(k * 256 + i as u32, &tile, &[Some(c)], &[0], &mut fills).unwrap(); }
                g.fill(&mut fills);
            }
            g.wait();
            println!("round {round}: {:.0} ms for 2048 tiles, {} MB", t.elapsed().as_secs_f64() * 1e3, g.gpu_bytes >> 20);
        }
    }

    /// A tile's normals come out of the vertex shader as they went into the vertex. (Needs a graphics card, so only by
    /// hand: cargo test --release tile_normals -- --ignored --nocapture)
    #[test]
    #[ignore]
    fn tile_normals() {
        use wgpu::util::DeviceExt;
        let g = super::Gpu::new(640, 360, 1 << 30).unwrap();
        let d = &g.device;
        let want: Vec<glam::DVec3> = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [-1.0, 0.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, -1.0], [0.8, -0.2, 0.5], [-0.3, 0.6, -0.7]]
            .into_iter().map(|n| glam::DVec3::from_array(n).normalize()).collect();
        // one point per normal, each on its own pixel of an 8 x 1 picture
        let mut v: Vec<u8> = Vec::new();
        for (i, n) in want.iter().enumerate() {
            v.extend_from_slice(bytemuck::cast_slice(&[(i as f32 + 0.5) / 4.0 - 1.0, 0.0, 0.5]));
            v.extend_from_slice(bytemuck::cast_slice(&crate::decode::oct_snorm16(*n)));
            v.extend_from_slice(bytemuck::cast_slice(&[0f32, 0.0]));
        }
        let vb = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: &v, usage: wgpu::BufferUsages::VERTEX });
        let mut cam = [0f32; 20];
        for i in 0..4 { cam[i * 5] = 1.0; }
        g.queue.write_buffer(&g.cam_buf, 0, bytemuck::cast_slice(&cam));
        let src = format!("{}\n@fragment fn told(i: VO) -> @location(0) vec4<f32> {{ return vec4<f32>(i.n, 1.0); }}", super::SHADER);
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor { label: None, source: wgpu::ShaderSource::Wgsl(src.into()) });
        let cam_layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: None, entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0, visibility: wgpu::ShaderStages::VERTEX_FRAGMENT, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None }] });
        let layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&cam_layout], push_constant_ranges: &[wgpu::PushConstantRange { stages: wgpu::ShaderStages::VERTEX, range: 0..16 }] });
        let pipe = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: None, layout: Some(&layout),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout { array_stride: super::VERTEX_SIZE as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &super::TILE_ATTRS }] },
            primitive: wgpu::PrimitiveState { topology: wgpu::PrimitiveTopology::PointList, ..Default::default() },
            depth_stencil: None, multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("told"), compilation_options: Default::default(), targets: &[Some(wgpu::TextureFormat::Rgba32Float.into())] }),
            multiview: None, cache: None,
        });
        let pic = d.create_texture(&wgpu::TextureDescriptor {
            label: None, size: wgpu::Extent3d { width: 8, height: 1, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba32Float, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC, view_formats: &[],
        });
        let back = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: 256, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let mut e = d.create_command_encoder(&Default::default());
        {
            let view = pic.create_view(&Default::default());
            let mut p = e.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } })], ..Default::default() });
            p.set_pipeline(&pipe);
            p.set_bind_group(0, &g.cam_bind, &[]);
            p.set_push_constants(wgpu::ShaderStages::VERTEX, 0, &[0u8; 16]);
            p.set_vertex_buffer(0, vb.slice(..));
            p.draw(0..8, 0..1);
        }
        e.copy_texture_to_buffer(pic.as_image_copy(), wgpu::TexelCopyBufferInfo { buffer: &back, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(256), rows_per_image: None } }, pic.size());
        g.queue.submit([e.finish()]);
        back.slice(..).map_async(wgpu::MapMode::Read, |r| r.unwrap());
        let _ = d.poll(wgpu::PollType::Wait);
        let got: Vec<[f32; 4]> = bytemuck::cast_slice(&back.slice(..128).get_mapped_range()).to_vec();
        for (w, g) in want.iter().zip(&got) { println!("{:.3?} -> {:.3?}", w.to_array(), &g[..3]); }
        for (w, g) in want.iter().zip(&got) {
            assert!(g[3] == 1.0 && w.as_vec3().distance(glam::Vec3::new(g[0], g[1], g[2])) < 1e-3, "{w:?} came out as {g:?}");
        }
    }

    #[test]
    fn half_floats() {
        for (v, b) in [(0.0f32, 0u16), (1.0, 0x3c00), (0.5, 0x3800), (65504.0, 0x7bff), (2.0, 0x4000), (6.103_515_6e-5, 0x0400), (1.0 / 3.0, 0x3555)] { assert_eq!(super::f16_bits(v), b, "{v}"); }
    }
    #[test]
    fn atmosphere_and_precip_shaders_validate() {
        check("atmosphere", &format!("{}\n{}\n{}\n{}", super::ATMOS_SHADER, crate::clouds::COMMON, crate::clouds::GROUND, crate::clouds::LIGHT));
        check("precip", include_str!("precip.wgsl"));
        check("glass", include_str!("glass.wgsl"));
        check("water", &format!("{}\n{}\n{}", include_str!("water.wgsl"), crate::clouds::COMMON, crate::clouds::GROUND));
    }
}
