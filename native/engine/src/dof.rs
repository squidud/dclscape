//! Lens blur: the app's DofPass (src/render/DofPass.ts), ported to wgpu.
//! Runs once per frame on the averaged sub-frames (the app runs it on each
//! sub-frame with a rotated sample pattern; here one pass with more samples).

use bytemuck::{Pod, Zeroable};

const SHADER: &str = include_str!("dof.wgsl");
const TILE: u32 = 16;

/// the app's DofParams for one frame (recorded), plus the projection terms
#[derive(Clone, Copy, Default)]
pub struct DofFrame {
    pub focal_mm: f64,
    pub f_number: f64,
    pub focus_m: f64,
    pub sensor_w_mm: f64,
    /// 1/e0, 1/e5, e8, e9 of the app's projection matrix
    pub tilt_shift: [f64; 4],
    pub tilt: f64,
    pub tilt_axis: f64,
    pub blades: f64,
    pub blade_curve: f64,
    pub blade_rotation: f64,
    pub squeeze: f64,
    /// anamorphic edge bokeh: tilt and bend of off-centre ovals (app DofParams.anaBend)
    pub ana_bend: f64,
    pub cat_eye: f64,
    pub bokeh_edge: f64,
    pub onion: f64,
    pub edge_soft: f64,
    pub fringe: f64,
    pub highlight_threshold: f64,
    pub samples: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct DofU {
    s: [[f32; 4]; 9],
}

struct Tex {
    tex: wgpu::Texture,
    view: wgpu::TextureView,
}

pub struct Dof {
    w: u32,
    h: u32,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    lin: wgpu::Sampler,
    near: wgpu::Sampler,
    p_coc: wgpu::RenderPipeline,
    p_tile: wgpu::RenderPipeline,
    p_dilate: wgpu::RenderPipeline,
    p_prefilter: wgpu::RenderPipeline,
    p_excess: wgpu::RenderPipeline,
    p_far: wgpu::RenderPipeline,
    p_near: wgpu::RenderPipeline,
    p_composite: wgpu::RenderPipeline,
    p_sprite: wgpu::RenderPipeline,
    coc: Tex,
    tile: Tex,
    dilate: Tex,
    half: Tex,
    excess: Tex,
    far: Tex,
    near_t: Tex,
    pub out: wgpu::Texture,
    out_view: wgpu::TextureView,
    area_key: (f64, f64),
    area_k: f64,
}

fn iris_area(blades: f64, curve: f64) -> f64 {
    if blades < 3.0 {
        return 1.0;
    }
    let n = 720;
    let mut a = 0.0;
    for i in 0..n {
        let th = i as f64 / n as f64 * std::f64::consts::TAU;
        let seg = std::f64::consts::TAU / blades;
        let x = (th % seg + seg) % seg - seg / 2.0;
        let r = (std::f64::consts::PI / blades).cos() / x.cos();
        let rr = r + (1.0 - r) * curve;
        a += rr * rr;
    }
    a / n as f64
}

impl Dof {
    pub fn new(device: &wgpu::Device, w: u32, h: u32) -> Dof {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("dof"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
        let frag = wgpu::ShaderStages::FRAGMENT | wgpu::ShaderStages::VERTEX;
        let tex_entry = |binding: u32, filterable: bool| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: frag,
            ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
            count: None,
        };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("dof"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: frag, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: frag, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: frag, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
                tex_entry(3, true),
                tex_entry(4, true),
                tex_entry(5, true),
                tex_entry(6, false),
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout], push_constant_ranges: &[] });
        let f16 = wgpu::TextureFormat::Rgba16Float;
        let mk = |vs: &str, fs: &str, blend: Option<wgpu::BlendState>| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(fs),
                layout: Some(&pl),
                vertex: wgpu::VertexState { module: &module, entry_point: Some(vs), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(fs), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: f16, blend, write_mask: wgpu::ColorWrites::ALL })] }),
                multiview: None,
                cache: None,
            })
        };
        let add = wgpu::BlendState {
            color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
            alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
        };
        let mktex = |tw: u32, th: u32, extra: wgpu::TextureUsages| {
            let tex = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("dof"),
                size: wgpu::Extent3d { width: tw.max(1), height: th.max(1), depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: f16,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | extra,
                view_formats: &[],
            });
            let view = tex.create_view(&Default::default());
            Tex { tex, view }
        };
        let (hw, hh) = (w.div_ceil(2), h.div_ceil(2));
        let (qw, qh) = (w.div_ceil(4), h.div_ceil(4));
        let (tw, th) = (w.div_ceil(TILE), h.div_ceil(TILE));
        let none = wgpu::TextureUsages::empty();
        let out = mktex(w, h, none);
        let smp = |f: wgpu::FilterMode| device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: f, min_filter: f, ..Default::default() });
        Dof {
            w,
            h,
            ubuf: device.create_buffer(&wgpu::BufferDescriptor { label: Some("dof"), size: std::mem::size_of::<DofU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }),
            lin: smp(wgpu::FilterMode::Linear),
            near: smp(wgpu::FilterMode::Nearest),
            p_coc: mk("vs_full", "fs_coc", None),
            p_tile: mk("vs_full", "fs_tile", None),
            p_dilate: mk("vs_full", "fs_dilate", None),
            p_prefilter: mk("vs_full", "fs_prefilter", None),
            p_excess: mk("vs_full", "fs_excess", None),
            p_far: mk("vs_full", "fs_gather_far", None),
            p_near: mk("vs_full", "fs_gather_near", None),
            p_composite: mk("vs_full", "fs_composite", None),
            p_sprite: mk("vs_sprite", "fs_sprite", Some(add)),
            coc: mktex(w, h, none),
            tile: mktex(tw, th, none),
            dilate: mktex(tw, th, none),
            half: mktex(hw, hh, none),
            excess: mktex(qw, qh, none),
            far: mktex(hw, hh, none),
            near_t: mktex(hw, hh, none),
            out_view: out.view,
            out: out.tex,
            layout,
            area_key: (-1.0, -1.0),
            area_k: 1.0,
        }
    }

    /// blur `accum` (colour x weight, weight in alpha) using `view_z`; result in `self.out` (alpha 1)
    pub fn run(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, accum: &wgpu::TextureView, view_z: &wgpu::TextureView, p: &DofFrame) {
        let (w, h) = (self.w as f32, self.h as f32);
        let max_coc = (w / 1920.0 * 90.0).max(4.0);
        if (p.blades, p.blade_curve) != self.area_key {
            self.area_key = (p.blades, p.blade_curve);
            self.area_k = iris_area(p.blades, p.blade_curve);
        }
        let tilt_z = if p.tilt.abs() > 1e-5 { p.tilt.sin() / (p.focal_mm * 0.001) } else { 0.0 };
        let f = |x: f64| x as f32;
        let uni = DofU {
            s: [
                [f(p.focal_mm), f(p.f_number), f(p.focus_m), f(p.sensor_w_mm)],
                [f(p.tilt_shift[0]), f(p.tilt_shift[1]), f(p.tilt_shift[2]), f(p.tilt_shift[3])],
                [f(p.tilt_axis.sin()), f(p.tilt_axis.cos()), f(tilt_z), w],
                [max_coc, f(p.edge_soft), w / h, f(p.highlight_threshold)],
                [f(p.blades), f(p.blade_curve), f(p.blade_rotation), f(p.squeeze.max(1.0))],
                [f(p.cat_eye), f(p.bokeh_edge), f(p.onion), f(p.fringe)],
                [p.samples.min(511) as f32, 0.0, 0.5, f(self.area_k)],
                [w, h, ((max_coc / TILE as f32).ceil() + 1.0).min(8.0), if p.squeeze > 1.0 { f(p.ana_bend) } else { 0.0 }],
                [self.w.div_ceil(2) as f32, self.h.div_ceil(2) as f32, self.w.div_ceil(4) as f32, self.h.div_ceil(4) as f32],
            ],
        };
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&uni));
        let bind = |a: &wgpu::TextureView, b: &wgpu::TextureView, c: &wgpu::TextureView| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.lin) },
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.near) },
                    wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(a) },
                    wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(b) },
                    wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::TextureView(c) },
                    wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::TextureView(view_z) },
                ],
            })
        };
        let pass = |enc: &mut wgpu::CommandEncoder, target: &wgpu::TextureView, pipe: &wgpu::RenderPipeline, bg: &wgpu::BindGroup, clear: bool, verts: u32, inst: u32| {
            let load = if clear { wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT) } else { wgpu::LoadOp::Load };
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: target, resolve_target: None, ops: wgpu::Operations { load, store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(pipe);
            rp.set_bind_group(0, bg, &[]);
            rp.draw(0..verts, 0..inst);
        };
        let s = &*self;
        let b_coc = bind(accum, &s.far.view, &s.far.view);
        pass(enc, &s.coc.view, &s.p_coc, &b_coc, true, 3, 1);
        let b = bind(&s.coc.view, &s.coc.view, &s.coc.view);
        pass(enc, &s.tile.view, &s.p_tile, &b, true, 3, 1);
        pass(enc, &s.half.view, &s.p_prefilter, &b, true, 3, 1);
        pass(enc, &s.excess.view, &s.p_excess, &b, true, 3, 1);
        let b = bind(&s.tile.view, &s.coc.view, &s.coc.view);
        pass(enc, &s.dilate.view, &s.p_dilate, &b, true, 3, 1);
        let b = bind(&s.half.view, &s.dilate.view, &s.coc.view);
        pass(enc, &s.far.view, &s.p_far, &b, true, 3, 1);
        pass(enc, &s.near_t.view, &s.p_near, &b, true, 3, 1);
        let b = bind(&s.coc.view, &s.far.view, &s.near_t.view);
        pass(enc, &s.out_view, &s.p_composite, &b, true, 3, 1);
        let b = bind(&s.coc.view, &s.excess.view, &s.near_t.view);
        let n = self.w.div_ceil(4) * self.h.div_ceil(4);
        pass(enc, &s.out_view, &s.p_sprite, &b, false, 6, n);
        let _ = (&s.coc.tex, &s.tile.tex, &s.dilate.tex, &s.half.tex, &s.excess.tex, &s.far.tex, &s.near_t.tex);
    }
}
