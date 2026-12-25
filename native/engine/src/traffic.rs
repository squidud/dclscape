//! Traffic handed over by the app (src/render/nativeTraffic.ts): vehicles, birds and
//! aircraft drawn into the G-buffer (traffic.wgsl), and the aircraft / vehicle point lights
//! and contrails of the app's SkyTrafficPass (skytraffic.wgsl).
//!
//! The app records what it would draw at each sub-frame time; the engine draws exactly
//! that. Files in the job's traffic dir:
//!   lib_*.trf          geometry, read once (ids are the app's)
//!   env.trf            the vehicles' PMREM reflection map in nine parts, one per light probe coefficient
//!   f{frame:04}_s{sub:02}.trf  one time sample (frames without their own sub files use s00)

use glam::{DMat4, DVec3};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use wgpu::util::DeviceExt;

/// The app's 64x64 decal alpha texture (GroundTraffic.tsx shadowMaterial), 8-bit as the canvas
/// stores it, with a mip chain built by 2x2 averaging as WebGL's generateMipmap does. The
/// mips matter: when a decal is small on screen the blurred levels spread its alpha past the
/// vehicle, where it shows (an analytic shape gave 35% less visible darkening than the app).
fn decal_texture(device: &wgpu::Device, queue: &wgpu::Queue) -> wgpu::Texture {
    let mut lv: Vec<Vec<f32>> = vec![(0..64 * 64).map(|i| {
        let (x, y) = ((i % 64) as f32, (i / 64) as f32);
        let (u, v) = ((x - 31.5).abs() / 32.0, (y - 31.5).abs() / 32.0);
        let d = u.max(v) * 0.6 + u.hypot(v) * 0.4;
        let a = ((1.0 - d) / 0.35).clamp(0.0, 1.0);
        (a * a * (3.0 - 2.0 * a) * 255.0).round()
    }).collect()];
    let mut n = 64usize;
    while n > 1 {
        let p = lv.last().unwrap(); let h = n / 2;
        let q = (0..h * h).map(|i| { let (x, y) = (i % h * 2, i / h * 2); ((p[y * n + x] + p[y * n + x + 1] + p[(y + 1) * n + x] + p[(y + 1) * n + x + 1]) / 4.0).round() }).collect();
        lv.push(q); n = h;
    }
    let data: Vec<u8> = lv.iter().flatten().map(|&v| v as u8).collect();
    device.create_texture_with_data(queue, &wgpu::TextureDescriptor {
        label: Some("decal alpha"), size: wgpu::Extent3d { width: 64, height: 64, depth_or_array_layers: 1 }, mip_level_count: lv.len() as u32, sample_count: 1,
        dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::R8Unorm, usage: wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
    }, wgpu::util::TextureDataOrder::MipMajor, &data)
}

const SHADER: &str = include_str!("traffic.wgsl");
const SKY_SHADER: &str = include_str!("skytraffic.wgsl");
const VSTRIDE: u64 = 36;
const ISTRIDE: u64 = 80;
const MAT_ALIGN: u64 = 256;

#[derive(Deserialize, serde::Serialize, Clone, Debug)]
pub struct TrafficJob {
    pub dir: String,
}

/// one parsed record: its json and the binary part the json points into
pub struct Record {
    pub json: Value,
    bin: Vec<u8>,
}

impl Record {
    pub fn read(path: &std::path::Path) -> anyhow::Result<Record> {
        let b = std::fs::read(path)?;
        anyhow::ensure!(b.len() >= 4, "traffic record {} is empty", path.display());
        let n = u32::from_le_bytes(b[0..4].try_into().unwrap()) as usize;
        let json: Value = serde_json::from_slice(&b[4..4 + n])?;
        let start = (4 + n).div_ceil(8) * 8;
        Ok(Record { json, bin: b[start.min(b.len())..].to_vec() })
    }
    fn span(&self, v: &Value, size: usize) -> &[u8] {
        let off = v["off"].as_u64().unwrap_or(0) as usize;
        let n = v["n"].as_u64().unwrap_or(0) as usize;
        &self.bin[off..off + n * size]
    }
    pub fn f32s(&self, v: &Value) -> Vec<f32> {
        if v.is_null() { return vec![]; }
        bytemuck::pod_collect_to_vec(self.span(v, 4))
    }
    pub fn f64s(&self, v: &Value) -> Vec<f64> {
        if v.is_null() { return vec![]; }
        bytemuck::pod_collect_to_vec(self.span(v, 8))
    }
    pub fn u32s(&self, v: &Value) -> Vec<u32> {
        if v.is_null() { return vec![]; }
        bytemuck::pod_collect_to_vec(self.span(v, 4))
    }
}

fn f3(v: &Value) -> [f32; 3] {
    let a = |i: usize| v.get(i).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32;
    [a(0), a(1), a(2)]
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct TU {
    vp: [f32; 16],
    view: [f32; 16],
    cam: [f32; 4],
    sun_dir: [f32; 4],
    sun_col: [f32; 4],
    sh: [[f32; 4]; 9],
    misc: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct MatU {
    color: [f32; 4],
    params: [f32; 4],
    spec: [f32; 4],
    emissive: [f32; 4],
    flags: [f32; 4],
}

fn mat_u(v: &Value) -> MatU {
    let f = |k: &str, d: f64| v.get(k).and_then(|x| x.as_f64()).unwrap_or(d) as f32;
    let b = |k: &str| if v.get(k).and_then(|x| x.as_bool()).unwrap_or(false) { 1.0 } else { 0.0 };
    let c = f3(&v["color"]);
    let s = f3(&v["specularColor"]);
    let e = f3(&v["emissive"]);
    MatU {
        color: [c[0], c[1], c[2], f("roughness", 1.0)],
        params: [f("metalness", 0.0), f("clearcoat", 0.0), f("clearcoatRoughness", 0.0), f("ior", 1.5)],
        spec: [s[0], s[1], s[2], f("specularIntensity", 1.0)],
        emissive: [e[0], e[1], e[2], f("envMapIntensity", 1.0)],
        flags: [b("vertexColors"), b("instanceColor"), b("sunVis"), b("physical")],
    }
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct BeamU {
    /// the piece in the frame: left, top; its G-buffer's size
    piece: [f32; 4],
    /// G-buffer size over piece size (x, y), extinction (1/m), light per cd/m2 with this sub-frame's weight
    scale: [f32; 4],
}

struct Geo {
    vbuf: wgpu::Buffer,
    count: u32,
    /// (start, count, material) in vertices
    groups: Vec<(u32, u32, u32)>,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind { Albedo, Lit, Lamp, Decal, Beam }

struct Draw {
    kind: Kind,
    geo: u32,
    inst: wgpu::Buffer,
    n: u32,
    /// material offsets into the frame's material buffer (lit), one per material slot
    mats: Vec<u32>,
    /// extinction of the air (1/m) and brightness of 1 cd/m2 (beams)
    air: [f32; 2],
}

/// the vehicles' light sources at one time
#[derive(Clone, Copy)]
struct VLight {
    sun_dir: [f32; 3],
    sun_col: [f32; 3],
    sh: [[f32; 4]; 9],
}

pub struct SkySample {
    pub lights: Vec<(DVec3, [f32; 3])>,
    /// world positions, (opacity, across)
    pub trails: Vec<(DVec3, [f32; 2])>,
    pub contrail_vis: f32,
}

struct Sub {
    draws: Vec<Draw>,
    light: Option<VLight>,
    sky: SkySample,
}

pub struct Traffic {
    dir: std::path::PathBuf,
    geos: HashMap<u32, Geo>,
    albedo: wgpu::RenderPipeline,
    lit: wgpu::RenderPipeline,
    lamp: wgpu::RenderPipeline,
    decal: wgpu::RenderPipeline,
    beam: wgpu::RenderPipeline,
    layout_beam: wgpu::BindGroupLayout,
    beam_buf: wgpu::Buffer,
    ubuf: wgpu::Buffer,
    layout0: wgpu::BindGroupLayout,
    layout1: wgpu::BindGroupLayout,
    bind0: wgpu::BindGroup,
    mat_buf: Option<(wgpu::Buffer, wgpu::BindGroup, u64)>,
    env: wgpu::Texture,
    /// the reflection map of each light probe coefficient alone: [coefficient][level][face, row, column]
    env_parts: Vec<Vec<Vec<f32>>>,
    /// the light probe the map in `env` was mixed for
    env_sh: Option<[[f32; 4]; 9]>,
    dfg: wgpu::Texture,
    sampler: wgpu::Sampler,
    max_lod: f32,
    has_env: bool,
    subs: Vec<Sub>,
    pub sky: Option<SkyTraffic>,
}

impl Traffic {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue, job: &TrafficJob) -> anyhow::Result<Traffic> {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("traffic"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
        let vf = wgpu::ShaderStages::VERTEX_FRAGMENT;
        let layout0 = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("traffic0"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: vf, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::Cube, multisampled: false }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 3, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
                wgpu::BindGroupLayoutEntry { binding: 4, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
            ],
        });
        let layout1 = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("traffic mat"),
            entries: &[wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: true, min_binding_size: wgpu::BufferSize::new(std::mem::size_of::<MatU>() as u64) }, count: None }],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout0, &layout1], push_constant_ranges: &[] });
        let vbufs = [
            wgpu::VertexBufferLayout { array_stride: VSTRIDE, step_mode: wgpu::VertexStepMode::Vertex, attributes: &wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3, 2 => Float32x3] },
            wgpu::VertexBufferLayout { array_stride: ISTRIDE, step_mode: wgpu::VertexStepMode::Instance, attributes: &wgpu::vertex_attr_array![3 => Float32x4, 4 => Float32x4, 5 => Float32x4, 6 => Float32x4, 7 => Float32x4] },
        ];
        let gbuf = |write: bool| -> [Option<wgpu::ColorTargetState>; 3] {
            let m = if write { wgpu::ColorWrites::ALL } else { wgpu::ColorWrites::empty() };
            [
                Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: None, write_mask: m }),
                Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: None, write_mask: m }),
                Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::R32Uint, blend: None, write_mask: m }),
            ]
        };
        let depth = |write: bool, bias: wgpu::DepthBiasState| wgpu::DepthStencilState { format: wgpu::TextureFormat::Depth32Float, depth_write_enabled: write, depth_compare: wgpu::CompareFunction::Greater, stencil: Default::default(), bias };
        let mk = |fs: &str, cull: Option<wgpu::Face>, targets: &[Option<wgpu::ColorTargetState>], ds: wgpu::DepthStencilState| device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(fs),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &vbufs },
            primitive: wgpu::PrimitiveState { cull_mode: cull, ..Default::default() },
            depth_stencil: Some(ds),
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(fs), compilation_options: Default::default(), targets }),
            multiview: None,
            cache: None,
        });
        let albedo = mk("fs_albedo", None, &gbuf(true), depth(true, Default::default()));
        let lit = mk("fs_lit", Some(wgpu::Face::Back), &gbuf(true), depth(true, Default::default()));
        let lamp = mk("fs_lamp", Some(wgpu::Face::Back), &gbuf(true), depth(true, Default::default()));
        // dst * (1 - a) into the albedo only; the depth offset is in fs_decal
        let mut dt = gbuf(false);
        dt[0] = Some(wgpu::ColorTargetState {
            format: wgpu::TextureFormat::Rgba16Float,
            blend: Some(wgpu::BlendState {
                color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::Zero, dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha, operation: wgpu::BlendOperation::Add },
                alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::Zero, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
            }),
            write_mask: wgpu::ColorWrites::COLOR,
        });
        let decal = mk("fs_decal", None, &dt, depth(false, Default::default()));

        // what the lamps throw on the road: added to the lit frame, from the G-buffer it was lit from
        let tex = |b: u32, ty: wgpu::TextureSampleType| wgpu::BindGroupLayoutEntry { binding: b, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Texture { sample_type: ty, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None };
        let plain = wgpu::TextureSampleType::Float { filterable: false };
        let layout_beam = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("beams"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: vf, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                tex(1, plain), tex(2, plain), tex(3, wgpu::TextureSampleType::Depth),
            ],
        });
        let add_light = wgpu::BlendState {
            color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
            alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::Zero, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
        };
        let beam = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("beams"),
            layout: Some(&device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout0, &layout_beam], push_constant_ranges: &[] })),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_beam"), compilation_options: Default::default(), buffers: &vbufs },
            // the far sides, so it works with the camera inside a box too
            primitive: wgpu::PrimitiveState { cull_mode: Some(wgpu::Face::Front), ..Default::default() },
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_beam"), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: Some(add_light), write_mask: wgpu::ColorWrites::COLOR })] }),
            multiview: None,
            cache: None,
        });
        let beam_buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("beams u"), size: std::mem::size_of::<BeamU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });

        let ubuf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("traffic u"), size: std::mem::size_of::<TU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let dfg = device.create_texture_with_data(queue, &wgpu::TextureDescriptor {
            label: Some("dfg"), size: wgpu::Extent3d { width: 16, height: 16, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rg16Float, usage: wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
        }, wgpu::util::TextureDataOrder::LayerMajor, bytemuck::cast_slice(&crate::dfg_lut::DFG_LUT));
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, mipmap_filter: wgpu::FilterMode::Linear,
            address_mode_u: wgpu::AddressMode::ClampToEdge, address_mode_v: wgpu::AddressMode::ClampToEdge, address_mode_w: wgpu::AddressMode::ClampToEdge, ..Default::default()
        });
        let decal_tex = decal_texture(device, queue);
        let dir = std::path::PathBuf::from(&job.dir);
        // the reflection map (or a black 1x1 cube without one): `prepare` mixes it from its nine parts
        let (size, env_parts) = match Record::read(&dir.join("env.trf")) {
            Ok(r) => {
                let level = |v: &Value| v.as_array().map(|l| l.iter().map(|x| r.f32s(x)).collect::<Vec<_>>()).unwrap_or_default();
                let parts: Vec<Vec<Vec<f32>>> = r.json["parts"].as_array().map(|a| a.iter().map(level).collect()).unwrap_or_default();
                anyhow::ensure!(parts.len() == 9 && parts.iter().all(|p| p.len() == parts[0].len() && !p.is_empty()), "env.trf does not hold the nine parts of the vehicles' reflection map");
                (r.json["size"].as_u64().unwrap_or(1) as u32, parts)
            }
            Err(_) => (1, vec![]),
        };
        let has_env = !env_parts.is_empty();
        let levels = env_parts.first().map_or(1, |p| p.len()) as u32;
        let max_lod = (levels - 1) as f32;
        let env = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("traffic env"), size: wgpu::Extent3d { width: size, height: size, depth_or_array_layers: 6 }, mip_level_count: levels, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba16Float, usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST, view_formats: &[],
        });
        let ev = env.create_view(&wgpu::TextureViewDescriptor { dimension: Some(wgpu::TextureViewDimension::Cube), ..Default::default() });
        let dv = dfg.create_view(&Default::default());
        let bind0 = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None, layout: &layout0,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: ubuf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&ev) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(&dv) },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::Sampler(&sampler) },
                wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(&decal_tex.create_view(&Default::default())) },
            ],
        });
        let mut t = Traffic { dir, geos: HashMap::new(), albedo, lit, lamp, decal, beam, layout_beam, beam_buf, ubuf, layout0, layout1, bind0, mat_buf: None, env, env_parts, env_sh: None, dfg, sampler, max_lod, has_env, subs: vec![], sky: None };
        // geometry library
        let mut libs: Vec<_> = std::fs::read_dir(&t.dir)?.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("lib_") && n.ends_with(".trf"))).collect();
        libs.sort();
        for p in libs {
            let r = Record::read(&p)?;
            for g in r.json["geometries"].as_array().cloned().unwrap_or_default() {
                t.add_geo(device, &r, &g);
            }
        }
        Ok(t)
    }

    fn add_geo(&mut self, device: &wgpu::Device, r: &Record, g: &Value) {
        let id = g["id"].as_u64().unwrap_or(0) as u32;
        let nv = g["vertices"].as_u64().unwrap_or(0) as usize;
        let pos = r.f32s(&g["position"]);
        let nor = r.f32s(&g["normal"]);
        let col = r.f32s(&g["color"]);
        let index = r.u32s(&g["index"]);
        let order: Vec<usize> = if index.is_empty() { (0..nv).collect() } else { index.iter().map(|i| *i as usize).collect() };
        let mut v = Vec::with_capacity(order.len() * 9);
        for &i in &order {
            v.extend_from_slice(&pos[i * 3..i * 3 + 3]);
            if nor.len() >= (i + 1) * 3 { v.extend_from_slice(&nor[i * 3..i * 3 + 3]) } else { v.extend_from_slice(&[0.0; 3]) }
            if col.len() >= (i + 1) * 3 { v.extend_from_slice(&col[i * 3..i * 3 + 3]) } else { v.extend_from_slice(&[1.0; 3]) }
        }
        let count = order.len() as u32;
        let groups = g["groups"].as_array().map(|a| a.iter().map(|x| {
            let s = x["start"].as_u64().unwrap_or(0) as u32;
            let c = x["count"].as_f64().map(|c| if c.is_finite() { c as u32 } else { count }).unwrap_or(count);
            (s.min(count), c.min(count - s.min(count)), x["material"].as_u64().unwrap_or(0) as u32)
        }).collect()).unwrap_or_default();
        if v.is_empty() { return; }
        let vbuf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("traffic geo"), contents: bytemuck::cast_slice(&v), usage: wgpu::BufferUsages::VERTEX });
        self.geos.insert(id, Geo { vbuf, count, groups });
    }

    /// load the time samples of `frame` (n sub-frames) relative to `origin`
    pub fn prepare(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, frame: usize, n: usize, origin: DVec3) -> anyhow::Result<()> {
        self.subs.clear();
        let mut mats: Vec<MatU> = vec![];
        let mut cache: Option<(std::path::PathBuf, usize)> = None;
        for s in 0..n {
            let mut p = self.dir.join(format!("f{frame:04}_s{s:02}.trf"));
            if !p.exists() { p = self.dir.join(format!("f{frame:04}_s00.trf")); }
            if !p.exists() {
                self.subs.push(Sub { draws: vec![], light: None, sky: SkySample { lights: vec![], trails: vec![], contrail_vis: 1.0 } });
                continue;
            }
            if let Some((cp, ci)) = &cache {
                if *cp == p {
                    let ci = *ci;
                    let copy = Sub {
                        draws: self.subs[ci].draws.iter().map(|d| Draw { kind: d.kind, geo: d.geo, inst: clone_buf(device, queue, &d.inst), n: d.n, mats: d.mats.clone(), air: d.air }).collect(),
                        light: self.subs[ci].light,
                        sky: SkySample { lights: self.subs[ci].sky.lights.clone(), trails: self.subs[ci].sky.trails.clone(), contrail_vis: self.subs[ci].sky.contrail_vis },
                    };
                    self.subs.push(copy);
                    continue;
                }
            }
            let r = Record::read(&p)?;
            let mut draws = vec![];
            for d in r.json["draws"].as_array().cloned().unwrap_or_default() {
                let kind = match d["kind"].as_str().unwrap_or("") { "albedo" => Kind::Albedo, "lit" => Kind::Lit, "lamp" => Kind::Lamp, "decal" => Kind::Decal, "beam" => Kind::Beam, _ => continue };
                let geo = d["geometry"].as_u64().unwrap_or(0) as u32;
                let ni = d["instances"].as_u64().unwrap_or(0) as usize;
                if ni == 0 || !self.geos.contains_key(&geo) { continue; }
                let m = r.f64s(&d["matrices"]);
                let c = r.f32s(&d["colors"]);
                let sv = r.f32s(&d["sunVis"]);
                // the share of the sky's light (vehicles), or where the lamps are (beams)
                let sky = r.f32s(&d["skyVis"]);
                let lamp = r.f32s(&d["lamp"]);
                let mut inst = Vec::with_capacity(ni * 20);
                for i in 0..ni {
                    let e = &m[i * 12..i * 12 + 12];
                    let t = [e[3] - origin.x, e[7] - origin.y, e[11] - origin.z];
                    for row in 0..3 {
                        inst.extend_from_slice(&[e[row * 4] as f32, e[row * 4 + 1] as f32, e[row * 4 + 2] as f32, t[row] as f32]);
                    }
                    inst.extend_from_slice(&[c.get(i * 3).copied().unwrap_or(1.0), c.get(i * 3 + 1).copied().unwrap_or(1.0), c.get(i * 3 + 2).copied().unwrap_or(1.0), sv.get(i).copied().unwrap_or(1.0)]);
                    if lamp.len() >= (i + 1) * 4 { inst.extend_from_slice(&lamp[i * 4..i * 4 + 4]) } else { inst.extend_from_slice(&[sky.get(i).copied().unwrap_or(1.0), 0.0, 0.0, 0.0]) }
                }
                let buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("traffic inst"), contents: bytemuck::cast_slice(&inst), usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_SRC });
                let dm: Vec<u32> = d["materials"].as_array().map(|a| a.iter().map(|x| { mats.push(mat_u(x)); (mats.len() - 1) as u32 }).collect()).unwrap_or_default();
                let f = |k: &str| d[k].as_f64().unwrap_or(0.0) as f32;
                draws.push(Draw { kind, geo, inst: buf, n: ni as u32, mats: dm, air: [f("beta"), f("cdUnits")] });
            }
            let light = r.json.get("vehicleLight").filter(|v| !v.is_null()).map(|v| {
                let mut sh = [[0f32; 4]; 9];
                let a = v["sh"].as_array().cloned().unwrap_or_default();
                for k in 0..9 { for c in 0..3 { sh[k][c] = a.get(k * 3 + c).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32; } }
                VLight { sun_dir: f3(&v["sunDir"]), sun_col: f3(&v["sunColor"]), sh }
            });
            let lp = r.f64s(&r.json["lights"]["position"]);
            let le = r.f32s(&r.json["lights"]["illuminance"]);
            let lights = (0..lp.len() / 3).map(|i| (DVec3::new(lp[i * 3], lp[i * 3 + 1], lp[i * 3 + 2]), [le[i * 3], le[i * 3 + 1], le[i * 3 + 2]])).collect();
            let tp = r.f64s(&r.json["trails"]["position"]);
            let ta = r.f32s(&r.json["trails"]["attr"]);
            let trails = (0..tp.len() / 3).map(|i| (DVec3::new(tp[i * 3], tp[i * 3 + 1], tp[i * 3 + 2]), [ta[i * 2], ta[i * 2 + 1]])).collect();
            let contrail_vis = r.json["trails"]["contrailVis"].as_f64().unwrap_or(1.0) as f32;
            cache = Some((p, self.subs.len()));
            self.subs.push(Sub { draws, light, sky: SkySample { lights, trails, contrail_vis } });
        }
        self.mix_env(queue);
        self.ensure_mat_buf(device);
        // the materials, 256-byte aligned for dynamic offsets
        if !mats.is_empty() {
            let mut bytes = vec![0u8; mats.len() * MAT_ALIGN as usize];
            for (i, m) in mats.iter().enumerate() {
                bytes[i * MAT_ALIGN as usize..i * MAT_ALIGN as usize + std::mem::size_of::<MatU>()].copy_from_slice(bytemuck::bytes_of(m));
            }
            let need = bytes.len() as u64;
            if self.mat_buf.as_ref().is_none_or(|m| m.2 < need) {
                let buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("traffic mats"), size: need.next_power_of_two().max(MAT_ALIGN), usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
                let bind = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None, layout: &self.layout1,
                    entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &buf, offset: 0, size: wgpu::BufferSize::new(std::mem::size_of::<MatU>() as u64) }) }],
                });
                let size = buf.size();
                self.mat_buf = Some((buf, bind, size));
            }
            queue.write_buffer(&self.mat_buf.as_ref().unwrap().0, 0, &bytes);
        }
        Ok(())
    }

    /// this frame's reflection map: the nine parts weighted by the light probe of its middle time sample
    fn mix_env(&mut self, queue: &wgpu::Queue) {
        let Some(l) = self.subs.get(self.subs.len() / 2).and_then(|s| s.light) else { return };
        if self.env_parts.is_empty() { return; }
        if let Some(was) = &self.env_sh {
            let (mut sum, mut off) = (0.0f32, 0.0f32);
            for (a, b) in was.iter().flatten().zip(l.sh.iter().flatten()) { sum += a.abs(); off += (a - b).abs(); }
            if off <= sum * 1e-3 { return; }
        }
        self.env_sh = Some(l.sh);
        let size = self.env.width();
        for level in 0..self.env_parts[0].len() {
            let s = (size >> level).max(1);
            let one = half::f16::ONE.to_bits();
            let mut px: Vec<u16> = Vec::with_capacity((s * s * 24) as usize);
            for i in 0..(s * s * 6) as usize {
                for c in 0..3 {
                    let v: f32 = (0..9).map(|k| self.env_parts[k][level].get(i).copied().unwrap_or(0.0) * l.sh[k][c]).sum();
                    px.push(half::f16::from_f32(v.max(0.0)).to_bits());
                }
                px.push(one);
            }
            queue.write_texture(
                wgpu::TexelCopyTextureInfo { texture: &self.env, mip_level: level as u32, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                bytemuck::cast_slice(&px),
                wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(s * 8), rows_per_image: Some(s) },
                wgpu::Extent3d { width: s, height: s, depth_or_array_layers: 6 },
            );
        }
    }

    pub fn has_draws(&self, s: usize) -> bool {
        self.subs.get(s).is_some_and(|x| !x.draws.is_empty())
    }

    pub fn sky_samples(&self) -> Vec<&SkySample> {
        self.subs.iter().map(|s| &s.sky).collect()
    }

    /// write sub-frame `s`'s uniforms (before the encoder that draws it is submitted)
    pub fn set_sub(&self, queue: &wgpu::Queue, s: usize, vp_rel: &DMat4, cam_rel: DVec3, view_rot: &DMat4) {
        let Some(sub) = self.subs.get(s) else { return };
        let l = sub.light.unwrap_or(VLight { sun_dir: [0.0, 0.0, 1.0], sun_col: [0.0; 3], sh: [[0.0; 4]; 9] });
        let u = TU {
            vp: vp_rel.as_mat4().to_cols_array(),
            view: view_rot.as_mat4().to_cols_array(),
            cam: [cam_rel.x as f32, cam_rel.y as f32, cam_rel.z as f32, 0.0],
            sun_dir: [l.sun_dir[0], l.sun_dir[1], l.sun_dir[2], 0.0],
            sun_col: [l.sun_col[0], l.sun_col[1], l.sun_col[2], 0.0],
            sh: l.sh,
            misc: [self.max_lod, if self.has_env { 1.0 } else { 0.0 }, 0.0, 0.0],
        };
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&u));
    }

    /// draw sub-frame `s` into the G-buffer pass (after the tiles); returns the draw count
    pub fn draw(&self, rp: &mut wgpu::RenderPass<'_>, s: usize) -> u64 {
        let Some(sub) = self.subs.get(s) else { return 0 };
        let mut n = 0;
        rp.set_bind_group(0, &self.bind0, &[]);
        // opaque first, then the decals (the app's transparent pass)
        for pass in [Kind::Albedo, Kind::Lit, Kind::Lamp, Kind::Decal] {
            if pass == Kind::Lit && (sub.light.is_none() || self.mat_buf.is_none()) { continue; }
            for d in sub.draws.iter().filter(|d| d.kind == pass) {
                let Some(g) = self.geos.get(&d.geo) else { continue };
                rp.set_pipeline(match pass { Kind::Albedo => &self.albedo, Kind::Lit => &self.lit, Kind::Lamp => &self.lamp, _ => &self.decal });
                rp.set_vertex_buffer(0, g.vbuf.slice(..));
                rp.set_vertex_buffer(1, d.inst.slice(..));
                let mat_bind = |rp: &mut wgpu::RenderPass<'_>, slot: usize| {
                    if let Some((_, bind, _)) = &self.mat_buf {
                        let k = d.mats.get(slot).or(d.mats.first()).copied().unwrap_or(0);
                        rp.set_bind_group(1, bind, &[(k as u64 * MAT_ALIGN) as u32]);
                    }
                };
                if pass == Kind::Lit && d.mats.len() > 1 && !g.groups.is_empty() {
                    for &(start, count, mi) in &g.groups {
                        if count == 0 { continue; }
                        mat_bind(rp, mi as usize);
                        rp.draw(start..start + count, 0..d.n);
                        n += 1;
                    }
                } else {
                    mat_bind(rp, 0);
                    rp.draw(0..g.count, 0..d.n);
                    n += 1;
                }
            }
        }
        n
    }

    pub fn has_beams(&self, s: usize) -> bool {
        self.subs.get(s).is_some_and(|x| x.draws.iter().any(|d| d.kind == Kind::Beam))
    }

    /// add what sub-frame `s`'s lamps throw on the road to one lit piece of the frame (viewport: x, y, w, h),
    /// from the G-buffer (with `margin` pixels more all round) it was lit from; `gain`: weight x pre-exposure
    #[allow(clippy::too_many_arguments)]
    pub fn draw_beams(&self, device: &wgpu::Device, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, s: usize, frame: &wgpu::TextureView, gbuf: [&wgpu::TextureView; 3], piece: [u32; 4], margin: u32, gain: f32) {
        let Some(sub) = self.subs.get(s) else { return };
        let Some((d, g)) = sub.draws.iter().find(|d| d.kind == Kind::Beam).and_then(|d| self.geos.get(&d.geo).map(|g| (d, g))) else { return };
        let [x, y, w, h] = piece.map(|v| v as f32);
        let m = margin as f32;
        let u = BeamU { piece: [x - m, y - m, w + 2.0 * m, h + 2.0 * m], scale: [(w + 2.0 * m) / w, (h + 2.0 * m) / h, d.air[0], d.air[1] * gain] };
        queue.write_buffer(&self.beam_buf, 0, bytemuck::bytes_of(&u));
        let bind = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None, layout: &self.layout_beam,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.beam_buf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(gbuf[0]) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(gbuf[1]) },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(gbuf[2]) },
            ],
        });
        let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("beams"), color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: frame, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        rp.set_viewport(x, y, w, h, 0.0, 1.0);
        rp.set_pipeline(&self.beam);
        rp.set_bind_group(0, &self.bind0, &[]);
        rp.set_bind_group(1, &bind, &[]);
        rp.set_vertex_buffer(0, g.vbuf.slice(..));
        rp.set_vertex_buffer(1, d.inst.slice(..));
        rp.draw(0..g.count, 0..d.n);
    }

    /// group 1 needs a buffer even when no draw is lit
    pub fn ensure_mat_buf(&mut self, device: &wgpu::Device) {
        if self.mat_buf.is_none() {
            let buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("traffic mats"), size: MAT_ALIGN, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
            let bind = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None, layout: &self.layout1,
                entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &buf, offset: 0, size: wgpu::BufferSize::new(std::mem::size_of::<MatU>() as u64) }) }],
            });
            self.mat_buf = Some((buf, bind, MAT_ALIGN));
        }
    }
}

fn clone_buf(device: &wgpu::Device, queue: &wgpu::Queue, b: &wgpu::Buffer) -> wgpu::Buffer {
    let nb = device.create_buffer(&wgpu::BufferDescriptor { label: Some("traffic inst"), size: b.size(), usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false });
    let mut enc = device.create_command_encoder(&Default::default());
    enc.copy_buffer_to_buffer(b, 0, &nb, 0, b.size());
    queue.submit([enc.finish()]);
    nb
}

// --- SkyTrafficPass ----------------------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct SkyU {
    vp: [f32; 16],
    inv_vp: [f32; 16],
    cam: [f32; 4],     // camera rel origin, w: pre-exposure
    fwd: [f32; 4],     // view axis (world), w: sprite size px
    sun: [f32; 4],     // world, toward the sun; w: contrail visibility
    res: [f32; 4],     // w, h, sigma, 1 / omega_px
    weight: [f32; 4],  // x: sub-frame weight
}

pub struct SkyTraffic {
    light: wgpu::RenderPipeline,
    trail: wgpu::RenderPipeline,
    add: wgpu::RenderPipeline,
    comp: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    tmp: wgpu::Texture,
    sum: wgpu::Texture,
    pub out: wgpu::Texture,
}

impl SkyTraffic {
    pub fn new(device: &wgpu::Device, w: u32, h: u32) -> SkyTraffic {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("sky traffic"), source: wgpu::ShaderSource::Wgsl(SKY_SHADER.into()) });
        let vf = wgpu::ShaderStages::VERTEX_FRAGMENT;
        let tex = |b: u32| wgpu::BindGroupLayoutEntry { binding: b, visibility: vf, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: false }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("sky traffic"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: vf, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                tex(1), tex(2), tex(3),
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout], push_constant_ranges: &[] });
        let union = wgpu::BlendState {
            color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
            alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha, operation: wgpu::BlendOperation::Add },
        };
        let addb = wgpu::BlendState { color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add }, alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add } };
        let mk = |vs: &str, fs: &str, blend: Option<wgpu::BlendState>, buffers: &[wgpu::VertexBufferLayout]| device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(fs),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some(vs), compilation_options: Default::default(), buffers },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(fs), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend, write_mask: wgpu::ColorWrites::ALL })] }),
            multiview: None,
            cache: None,
        });
        let light = mk("vs_light", "fs_light", Some(union), &[wgpu::VertexBufferLayout { array_stride: 24, step_mode: wgpu::VertexStepMode::Instance, attributes: &wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3] }]);
        let trail = mk("vs_trail", "fs_trail", Some(union), &[wgpu::VertexBufferLayout { array_stride: 20, step_mode: wgpu::VertexStepMode::Vertex, attributes: &wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x2] }]);
        let add = mk("vs_full", "fs_add", Some(addb), &[]);
        let comp = mk("vs_full", "fs_comp", None, &[]);
        let t = |label: &str| device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label), size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba16Float, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC, view_formats: &[],
        });
        let ubuf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("sky traffic u"), size: std::mem::size_of::<SkyU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        SkyTraffic { light, trail, add, comp, layout, ubuf, tmp: t("sky tmp"), sum: t("sky sum"), out: t("sky out") }
    }

    /// the lights and contrails of every sub-frame (`vps`: full-frame view-projections, `cams`
    /// the sub-frame cameras) over `frame`, into `out`. False when there was nothing to draw.
    #[allow(clippy::too_many_arguments)]
    pub fn run(&self, device: &wgpu::Device, queue: &wgpu::Queue, frame: &wgpu::TextureView, vz: &wgpu::TextureView, samples: &[&SkySample], vps: &[DMat4], cams: &[DMat4], origin: DVec3, sun: DVec3, vfov: f64, pre_exposure: f32, w: u32, h: u32) -> bool {
        if samples.iter().all(|s| s.lights.is_empty() && s.trails.is_empty()) { return false; }
        let tv = self.tmp.create_view(&Default::default());
        let sv = self.sum.create_view(&Default::default());
        let ov = self.out.create_view(&Default::default());
        let bind = |a: &wgpu::TextureView, b: &wgpu::TextureView, c: &wgpu::TextureView| device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None, layout: &self.layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(a) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(b) },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(c) },
            ],
        });
        let scale = (h as f64 / 1080.0).max(1.0);
        let sprite = 2.0 * scale.ceil() + 2.0;
        let omega = ((2.0 * (vfov * 0.5).tan()) / h as f64).powi(2);
        let n = samples.len().min(vps.len()).max(1);
        let rel = DMat4::from_translation(origin);
        let mk_u = |s: usize, contrail: f32| {
            let vp = vps[s.min(vps.len() - 1)] * rel;
            let c = cams[s.min(cams.len() - 1)];
            let cp = c.w_axis.truncate() - origin;
            let fwd = -c.z_axis.truncate().normalize();
            SkyU {
                vp: vp.as_mat4().to_cols_array(), inv_vp: vp.inverse().as_mat4().to_cols_array(),
                cam: [cp.x as f32, cp.y as f32, cp.z as f32, pre_exposure],
                fwd: [fwd.x as f32, fwd.y as f32, fwd.z as f32, sprite as f32],
                sun: [sun.x as f32, sun.y as f32, sun.z as f32, contrail],
                res: [w as f32, h as f32, scale as f32, (1.0 / omega) as f32],
                weight: [1.0 / n as f32, 0.0, 0.0, 0.0],
            }
        };
        let clear = |enc: &mut wgpu::CommandEncoder, v: &wgpu::TextureView| {
            enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: v, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        };
        {
            let mut enc = device.create_command_encoder(&Default::default());
            clear(&mut enc, &sv);
            queue.submit([enc.finish()]);
        }
        let mut vis = 0.0;
        for s in 0..n {
            let smp = samples[s];
            vis += smp.contrail_vis / n as f32;
            queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&mk_u(s, smp.contrail_vis)));
            let lights: Vec<f32> = smp.lights.iter().flat_map(|(p, e)| { let r = *p - origin; [r.x as f32, r.y as f32, r.z as f32, e[0], e[1], e[2]] }).collect();
            let trails: Vec<f32> = smp.trails.iter().flat_map(|(p, a)| { let r = *p - origin; [r.x as f32, r.y as f32, r.z as f32, a[0], a[1]] }).collect();
            let mut enc = device.create_command_encoder(&Default::default());
            {
                let b = bind(vz, vz, vz);
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("sky traffic"), color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &tv, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
                rp.set_bind_group(0, &b, &[]);
                let tb; let lb;
                if !trails.is_empty() {
                    tb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&trails), usage: wgpu::BufferUsages::VERTEX });
                    rp.set_pipeline(&self.trail);
                    rp.set_vertex_buffer(0, tb.slice(..));
                    rp.draw(0..(trails.len() / 5) as u32, 0..1);
                }
                if !lights.is_empty() {
                    lb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&lights), usage: wgpu::BufferUsages::VERTEX });
                    rp.set_pipeline(&self.light);
                    rp.set_vertex_buffer(0, lb.slice(..));
                    rp.draw(0..6, 0..(lights.len() / 6) as u32);
                }
            }
            {
                let b = bind(&tv, vz, vz);
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("sky traffic add"), color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &sv, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
                rp.set_pipeline(&self.add);
                rp.set_bind_group(0, &b, &[]);
                rp.draw(0..3, 0..1);
            }
            queue.submit([enc.finish()]);
        }
        // composite with the last sub-frame's camera
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&mk_u(n - 1, vis)));
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let b = bind(frame, &sv, vz);
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("sky traffic comp"), color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &ov, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(&self.comp);
            rp.set_bind_group(0, &b, &[]);
            rp.draw(0..3, 0..1);
        }
        queue.submit([enc.finish()]);
        true
    }
}
