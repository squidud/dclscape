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
use glam::{DMat4, DVec3};
use std::collections::{HashMap, HashSet};
use wgpu::util::DeviceExt;

pub const MARGIN: u32 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

struct GpuPrim {
    vbuf: wgpu::Buffer,
    ibuf: wgpu::Buffer,
    count: u32,
    bind: wgpu::BindGroup,
}

struct GpuTile {
    prims: Vec<GpuPrim>,
    _textures: Vec<wgpu::Texture>,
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
        for p in &self.prims {
            p.vbuf.destroy();
            p.ibuf.destroy();
        }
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

struct Targets {
    w: u32,
    h: u32,
    color: wgpu::Texture,
    id: wgpu::Texture,
    depth: wgpu::Texture,
    /// readback for depth (f32) or ids (u32), rows padded to 256 bytes
    readback: wgpu::Buffer,
}

pub struct Gpu {
    /// kept for generate_report (wgpu's own resource counts)
    instance: wgpu::Instance,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_name: String,
    color_pipeline: wgpu::RenderPipeline,
    depth_pipeline: wgpu::RenderPipeline,
    accum_pipeline: wgpu::RenderPipeline,
    final_pipeline: wgpu::RenderPipeline,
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
    /// read whenever we hold no tiles, the largest kept
    fixed: std::sync::atomic::AtomicU64,
    pub draws: u64,
    clock: u64,
    /// world origin the camera matrices and tile offsets are relative to (f32 precision near the camera)
    origin: DVec3,
}

const SHADER: &str = r#"
struct Cam { vp: mat4x4<f32>, light: vec4<f32> }
@group(0) @binding(0) var<uniform> cam: Cam;
struct TilePc { offset: vec3<f32>, id: u32 }
var<push_constant> pc: TilePc;
@group(1) @binding(0) var tex: texture_2d<f32>;
@group(1) @binding(1) var smp: sampler;
struct VO { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>, @location(1) n: vec3<f32>, @location(2) @interpolate(flat) id: u32 }
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) n: vec4<f32>, @location(2) uv: vec2<f32>) -> VO {
  var o: VO;
  o.pos = cam.vp * vec4<f32>(p + pc.offset, 1.0);
  o.uv = uv;
  o.n = n.xyz;
  o.id = pc.id;
  return o;
}
@vertex fn vs_depth(@location(0) p: vec3<f32>) -> @builtin(position) vec4<f32> {
  return cam.vp * vec4<f32>(p + pc.offset, 1.0);
}
struct FO { @location(0) c: vec4<f32>, @location(1) id: u32 }
@fragment fn fs(i: VO) -> FO {
  let a = textureSample(tex, smp, i.uv).rgb;
  let l = max(dot(normalize(i.n), cam.light.xyz), 0.0);
  var o: FO;
  o.c = vec4<f32>(a * (0.55 + 0.45 * l), 1.0);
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
@fragment fn fs_accum(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let c = textureLoad(src, vec2<i32>(floor(p.xy - apc.offset)), 0);
  return vec4<f32>(c.rgb * apc.weight, apc.weight);
}
@fragment fn fs_final(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let c = textureLoad(src, vec2<i32>(floor(p.xy)), 0);
  return vec4<f32>(c.rgb, 1.0);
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
pub fn projection(vfov_rad: f64, aspect: f64, near: f64) -> DMat4 {
    let f = 1.0 / (vfov_rad * 0.5).tan();
    DMat4::from_cols_array(&[f / aspect, 0.0, 0.0, 0.0, 0.0, f, 0.0, 0.0, 0.0, 0.0, 0.0, -1.0, 0.0, 0.0, near, 0.0])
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
pub fn sample_vp(piece: &Rect, w: u32, h: u32, vfov: f64, cam: &DMat4, s: usize) -> DMat4 {
    crop(piece, w, h, jitter(s)) * projection(vfov, w as f64 / h as f64, 0.5) * cam.inverse()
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
        let color_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("tiles"),
            layout: Some(&color_layout),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout { array_stride: VERTEX_SIZE as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &wgpu::vertex_attr_array![0 => Float32x3, 1 => Snorm8x4, 2 => Float32x2] }],
            },
            primitive: wgpu::PrimitiveState { cull_mode: None, ..Default::default() },
            depth_stencil: Some(depth_state.clone()),
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs"), compilation_options: Default::default(), targets: &[Some(wgpu::TextureFormat::Rgba16Float.into()), Some(wgpu::TextureFormat::R32Uint.into())] }),
            multiview: None,
            cache: None,
        });
        let depth_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("tiles depth"),
            layout: Some(&depth_layout),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs_depth"),
                compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout { array_stride: VERTEX_SIZE as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &wgpu::vertex_attr_array![0 => Float32x3] }],
            },
            primitive: wgpu::PrimitiveState { cull_mode: None, ..Default::default() },
            depth_stencil: Some(depth_state),
            multisample: Default::default(),
            fragment: None,
            multiview: None,
            cache: None,
        });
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
        let accum_pipeline = full("fs_accum", wgpu::TextureFormat::Rgba16Float, Some(add));
        let final_pipeline = full("fs_final", wgpu::TextureFormat::Rgba8UnormSrgb, None);
        let cam_buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("cam"), size: std::mem::size_of::<CamUbo>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let cam_bind = device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &cam_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: cam_buf.as_entire_binding() }] });
        let mk_sampler = |mode: wgpu::AddressMode| device.create_sampler(&wgpu::SamplerDescriptor { address_mode_u: mode, address_mode_v: mode, mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, mipmap_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let samplers = [mk_sampler(wgpu::AddressMode::ClampToEdge), mk_sampler(wgpu::AddressMode::Repeat), mk_sampler(wgpu::AddressMode::MirrorRepeat)];
        let white = device.create_texture_with_data(&queue, &wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba8UnormSrgb, usage: wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[] }, Default::default(), &[200, 200, 200, 255]);
        let tex2d = |w: u32, h: u32, format: wgpu::TextureFormat, usage: wgpu::TextureUsages| device.create_texture(&wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format, usage, view_formats: &[] });
        let accum = tex2d(width, height, wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING);
        let final_tex = tex2d(width, height, wgpu::TextureFormat::Rgba8UnormSrgb, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC);
        let frame_readback = device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (padded_row(width * 4) * height) as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false });
        Ok(Gpu {
            instance, device, queue, adapter_name, color_pipeline, depth_pipeline, accum_pipeline, final_pipeline, tex_layout, one_tex_layout, cam_buf, cam_bind, samplers, white, width, height, accum, final_tex, frame_readback,
            targets: None, tiles: HashMap::new(), gpu_bytes: 0, budget, vram: crate::vram::Vram::new(), unified: None, integrated, uploaded_bytes: 0, pending: 0, oom_retries: 0, compactions: 0, fixed: std::sync::atomic::AtomicU64::new(0), draws: 0, clock: 0, origin: DVec3::ZERO,
        })
    }

    /// uploaded with every image at least as fine as `need`
    pub fn has_at(&self, node: u32, need: &[u32]) -> bool {
        self.tiles.get(&node).is_some_and(|t| t.levels.len() == need.len() && t.levels.iter().zip(need).all(|(a, b)| a <= b))
    }

    pub fn drop_tile(&mut self, node: u32) {
        if let Some(t) = self.tiles.remove(&node) {
            self.gpu_bytes -= t.bytes;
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
        if self.gpu_bytes == 0 {
            self.fixed.fetch_max(cur, Relaxed);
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
        self.budget.min((target - fixed) * 10 / 13)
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
        let extra = cur.saturating_sub(self.gpu_bytes);
        if extra < (1536 << 20).max(self.gpu_bytes) {
            return false;
        }
        self.tiles.clear();
        self.gpu_bytes = 0;
        self.flush();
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

    /// upload a decoded tile; each image from `need[i]` (a level of its full chain) down
    pub fn upload(&mut self, node: u32, d: &Decoded, chains: &[Option<&MipChain>], need: &[u32]) {
        for attempt in 0..4 {
            self.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            self.device.push_error_scope(wgpu::ErrorFilter::Validation);
            self.upload_once(node, d, chains, need);
            let v = pollster::block_on(self.device.pop_error_scope());
            let o = pollster::block_on(self.device.pop_error_scope());
            let Some(e) = o.or(v) else { return };
            // the card is full after all: drop this tile, free the oldest quarter and try again
            self.drop_tile(node);
            self.oom_retries += 1;
            eprintln!("GPU out of memory uploading a tile (attempt {}): {e}", attempt + 1);
            let mut v: Vec<(u64, u32)> = self.tiles.iter().map(|(k, t)| (t.last_used, *k)).collect();
            v.sort_unstable();
            for (_, k) in v.iter().take(v.len() / 4 + 1) {
                self.drop_tile(*k);
            }
            self.flush();
        }
        eprintln!("GPU out of memory: tile {node} left out of this frame");
    }

    fn upload_once(&mut self, node: u32, d: &Decoded, chains: &[Option<&MipChain>], need: &[u32]) {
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
                        let (mw, mh) = ((w >> m).max(1), (h >> m).max(1));
                        self.queue.write_texture(
                            wgpu::TexelCopyTextureInfo { texture: &t, mip_level: m as u32, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                            px,
                            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(mw * 4), rows_per_image: Some(mh) },
                            wgpu::Extent3d { width: mw, height: mh, depth_or_array_layers: 1 },
                        );
                        bytes += px.len() as u64;
                    }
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
        for p in &d.prims {
            if p.indices.is_empty() {
                continue;
            }
            let vbuf = self.device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: &p.vertices, usage: wgpu::BufferUsages::VERTEX });
            let ibuf = self.device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&p.indices), usage: wgpu::BufferUsages::INDEX });
            bytes += (p.vertices.len() + p.indices.len() * 4) as u64;
            let view = p.image.and_then(|i| views.get(i).and_then(|v| v.as_ref())).unwrap_or(&white_view);
            let wrap = p.wrap[0].min(2) as usize;
            let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.tex_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(view) }, wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.samplers[wrap]) }] });
            prims.push(GpuPrim { vbuf, ibuf, count: p.indices.len() as u32, bind });
        }
        self.gpu_bytes += bytes;
        self.uploaded_bytes += bytes;
        self.pending += bytes;
        if self.pending > 256 << 20 {
            self.flush();
        }
        self.tiles.insert(node, GpuTile { prims, _textures: textures, center: d.center, bytes, last_used: self.clock, levels });
    }

    /// start a frame: clear the accumulation; matrices and offsets are relative to `origin` from here on
    pub fn begin_frame(&mut self, origin: DVec3) {
        self.origin = origin;
        let mut enc = self.device.create_command_encoder(&Default::default());
        let v = self.accum.create_view(&Default::default());
        enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &v, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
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
            id: mk(wgpu::TextureFormat::R32Uint, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC),
            depth: mk(wgpu::TextureFormat::Depth32Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC),
            readback: self.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (padded_row(w * 4) * h) as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false }),
        });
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
        rp.set_pipeline(if depth_only { &self.depth_pipeline } else { &self.color_pipeline });
        rp.set_bind_group(0, &self.cam_bind, &[]);
        let origin = self.origin;
        let mut n = 0u64;
        for id in draw {
            let Some(t) = self.tiles.get(id) else { continue };
            let o = (t.center - origin).as_vec3();
            let pc = TilePc { offset: [o.x, o.y, o.z], id: id + 1 };
            rp.set_push_constants(wgpu::ShaderStages::VERTEX, 0, bytemuck::bytes_of(&pc));
            for p in &t.prims {
                if !depth_only {
                    rp.set_bind_group(1, &p.bind, &[]);
                }
                rp.set_vertex_buffer(0, p.vbuf.slice(..));
                rp.set_index_buffer(p.ibuf.slice(..), wgpu::IndexFormat::Uint32);
                rp.draw_indexed(0..p.count, 0, 0..1);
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
    pub fn render_piece(&mut self, piece: &Rect, draw: &[u32], vps: &[DMat4], light: DVec3, id_samples: &[usize]) -> HashSet<u32> {
        self.clock += 1;
        let (pw, ph) = (piece.w + 2 * MARGIN, piece.h + 2 * MARGIN);
        self.ensure_targets(pw, ph);
        self.touch(draw);
        let mut n_draws = 0u64;
        let (color, id, depth) = { let t = self.targets.as_ref().unwrap(); (t.color.create_view(&Default::default()), t.id.create_view(&Default::default()), t.depth.create_view(&Default::default())) };
        let accum_view = self.accum.create_view(&Default::default());
        let src_bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.one_tex_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&color) }] });
        let n = vps.len() as u32;
        let mut seen = HashSet::new();
        for (s, vp) in vps.iter().enumerate() {
            self.set_camera(vp, light);
            let mut enc = self.device.create_command_encoder(&Default::default());
            {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: None,
                    color_attachments: &[
                        Some(wgpu::RenderPassColorAttachment { view: &color, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color { r: 0.55, g: 0.68, b: 0.85, a: 1.0 }), store: wgpu::StoreOp::Store } }),
                        Some(wgpu::RenderPassColorAttachment { view: &id, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } }),
                    ],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &depth, depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(0.0), store: wgpu::StoreOp::Discard }), stencil_ops: None }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                });
                rp.set_viewport(0.0, 0.0, pw as f32, ph as f32, 0.0, 1.0);
                n_draws += self.record(&mut rp, draw, false);
            }
            {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &accum_view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
                rp.set_viewport(piece.x as f32, piece.y as f32, piece.w as f32, piece.h as f32, 0.0, 1.0);
                rp.set_pipeline(&self.accum_pipeline);
                rp.set_bind_group(0, &src_bind, &[]);
                let pc = AccumPc { offset: [piece.x as f32 - MARGIN as f32, piece.y as f32 - MARGIN as f32], weight: 1.0 / n as f32, _pad: 0.0 };
                rp.set_push_constants(wgpu::ShaderStages::FRAGMENT, 0, bytemuck::bytes_of(&pc));
                rp.draw(0..3, 0..1);
            }
            self.queue.submit([enc.finish()]);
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
        let (color, id, depth) = { let t = self.targets.as_ref().unwrap(); (t.color.create_view(&Default::default()), t.id.create_view(&Default::default()), t.depth.create_view(&Default::default())) };
        let mut enc = self.device.create_command_encoder(&Default::default());
        enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: None,
            color_attachments: &[
                Some(wgpu::RenderPassColorAttachment { view: &color, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } }),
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
        let (color, id, depth) = { let t = self.targets.as_ref().unwrap(); (t.color.create_view(&Default::default()), t.id.create_view(&Default::default()), t.depth.create_view(&Default::default())) };
        self.set_camera(vp, DVec3::Z);
        let mut enc = self.device.create_command_encoder(&Default::default());
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment { view: &color, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } }),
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

    pub fn wait(&self) {
        let _ = self.device.poll(wgpu::PollType::Wait);
    }

    /// the finished frame as RGBA8 (sRGB)
    pub fn read_frame(&mut self) -> Vec<u8> {
        let accum_view = self.accum.create_view(&Default::default());
        let final_view = self.final_tex.create_view(&Default::default());
        let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.one_tex_layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&accum_view) }] });
        let row = padded_row(self.width * 4);
        let mut enc = self.device.create_command_encoder(&Default::default());
        {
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
