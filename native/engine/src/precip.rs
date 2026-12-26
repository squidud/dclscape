//! Rain and falling snow (the app's PrecipPass), once per frame on the averaged frame. See precip.wgsl.

use glam::{DMat3, DMat4, DVec3};
use serde::Deserialize;

const SHADER: &str = include_str!("precip.wgsl");
/// particles drawn per layer (the app's COUNT)
pub const COUNT: usize = 60000;
/// one uniform slot (the struct is 400 bytes; dynamic offsets step 256)
const SLOT: u64 = 512;

/// the app's PrecipPass params this frame (Effects.tsx)
#[derive(Deserialize, serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PrecipJob {
    pub rain: f64,
    pub snow: f64,
    /// ENU m/s
    pub wind: [f64; 3],
    pub cam_vel: [f64; 3],
    /// the camera in the particles' anchored ENU frame (m)
    pub cam_local: [f64; 3],
    /// ENU -> tileset frame rotation, column-major 3x3
    pub enu_basis: Vec<f64>,
    /// seconds a streak covers
    pub shutter: f64,
    pub time: f64,
    /// how far the wind has carried everything by then (m, ENU); from an older app: as if it had always blown like now
    pub run: Option<[f64; 2]>,
    pub focus_dist: f64,
    /// defocus: CoC px = cocK * |1/focus - 1/z|, for this render's width
    pub coc_k: f64,
    /// camera height above ground (m)
    pub agl: f64,
    /// Snow visibility scale (0 from an older app: 1)
    pub snow_vis: f64,
    /// Snow flakes scale (0 from an older app: 1; the app sends 0 only with flakes off, as 1e-6)
    pub snow_flakes: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
struct PrecipU {
    box_: [f32; 4],
    layer: [f32; 4],
    inner: [f32; 4],
    cam_local: [f32; 4],
    fall: [f32; 4],
    cam_vel: [f32; 4],
    e2v0: [f32; 4],
    e2v1: [f32; 4],
    e2v2: [f32; 4],
    proj: [f32; 16],
    res: [f32; 4],
    flags: [f32; 4],
    v2e0: [f32; 4],
    v2e1: [f32; 4],
    v2e2: [f32; 4],
    cam_enu: [f32; 4],
    wind: [f32; 4],
    misc: [f32; 4],
    proj_inv: [f32; 16],
}

pub struct Precip {
    particle_pipeline: wgpu::RenderPipeline,
    env_pipeline: wgpu::RenderPipeline,
    comp_pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    sampler: wgpu::Sampler,
    seeds: wgpu::Buffer,
    particles: wgpu::Texture,
    env: [wgpu::Texture; 2],
    dummy: wgpu::Texture,
    pub out: wgpu::Texture,
    env_idx: usize,
    env_time: f64,
}

fn tex(device: &wgpu::Device, w: u32, h: u32, label: &str, extra: wgpu::TextureUsages) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: Some(label), size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
        dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba16Float, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | extra, view_formats: &[],
    })
}

/// a three.js PerspectiveCamera's GL projection (near 1 m, far 1e7 m: only clip z sees them)
pub fn gl_projection(lens: crate::gpu::Lens, aspect: f64) -> DMat4 {
    let (n, fr) = (1.0f64, 1.0e7f64);
    let tv = (lens.vfov * 0.5).tan();
    DMat4::from_cols_array(&[
        1.0 / (aspect * tv), 0.0, 0.0, 0.0,
        0.0, 1.0 / tv, 0.0, 0.0,
        lens.shift[0], lens.shift[1], -(fr + n) / (fr - n), -1.0,
        0.0, 0.0, -2.0 * fr * n / (fr - n), 0.0,
    ])
}

impl Precip {
    /// `seeds`: COUNT x 4 floats in 0..1 (the app's random particle seeds); none = a fixed sequence
    pub fn new(device: &wgpu::Device, w: u32, h: u32, seeds: Option<&[f32]>) -> Precip {
        use wgpu::util::DeviceExt;
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("precip"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
        let vf = wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT;
        let t = |b: u32, filterable: bool| wgpu::BindGroupLayoutEntry { binding: b, visibility: vf, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("precip"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: vf, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: true, min_binding_size: wgpu::BufferSize::new(std::mem::size_of::<PrecipU>() as u64) }, count: None },
                t(1, true), t(2, false), t(3, false), t(4, false), t(5, false),
                wgpu::BindGroupLayoutEntry { binding: 6, visibility: vf, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout], push_constant_ranges: &[] });
        let f16 = wgpu::TextureFormat::Rgba16Float;
        // premultiplied: One, OneMinusSrcAlpha (the app's CustomBlending)
        let blend = wgpu::BlendState {
            color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha, operation: wgpu::BlendOperation::Add },
            alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha, operation: wgpu::BlendOperation::Add },
        };
        let particle_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("precip particles"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &module, entry_point: Some("vs_particle"), compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout { array_stride: 16, step_mode: wgpu::VertexStepMode::Instance, attributes: &wgpu::vertex_attr_array![0 => Float32x4] }],
            },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_particle"), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: f16, blend: Some(blend), write_mask: wgpu::ColorWrites::ALL })] }),
            multiview: None,
            cache: None,
        });
        let full = |entry: &str, label: &str| device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_full"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(entry), compilation_options: Default::default(), targets: &[Some(f16.into())] }),
            multiview: None,
            cache: None,
        });
        let env_pipeline = full("fs_env", "precip env");
        let comp_pipeline = full("fs_comp", "precip comp");
        let ubuf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("precip"), size: SLOT * 4, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let data: Vec<f32> = match seeds {
            Some(s) if s.len() >= COUNT * 4 => s[..COUNT * 4].to_vec(),
            _ => {
                // xorshift: the same particles every run
                let mut x: u32 = 0x9e37_79b9;
                (0..COUNT * 4).map(|_| { x ^= x << 13; x ^= x >> 17; x ^= x << 5; (x >> 8) as f32 / 16_777_216.0 }).collect()
            }
        };
        let seeds = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("precip seeds"), contents: bytemuck::cast_slice(&data), usage: wgpu::BufferUsages::VERTEX });
        Precip {
            particle_pipeline, env_pipeline, comp_pipeline, layout, ubuf, sampler, seeds,
            particles: tex(device, w, h, "precip particles", wgpu::TextureUsages::empty()),
            env: [tex(device, 2, 1, "precip env", wgpu::TextureUsages::empty()), tex(device, 2, 1, "precip env", wgpu::TextureUsages::empty())],
            dummy: tex(device, 1, 1, "precip dummy", wgpu::TextureUsages::empty()),
            out: tex(device, w, h, "precip out", wgpu::TextureUsages::COPY_SRC),
            env_idx: 0,
            env_time: f64::NAN,
        }
    }

    /// `frame` the averaged frame, `vz` its view distances; `cam` the camera -> tileset frame
    #[allow(clippy::too_many_arguments)]
    pub fn run(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, frame: &wgpu::TextureView, vz: &wgpu::TextureView, cam: &DMat4, lens: crate::gpu::Lens, w: u32, h: u32, p: &PrecipJob) {
        let snow = p.snow > p.rain;
        let amount = p.rain.max(p.snow);
        let fall = if snow { 1.0 } else { 6.5 };
        // as PrecipPass.ts: the haze by the Snow visibility scale, the flakes by the Snow flakes scale
        let vis_k = if p.snow_vis > 0.0 { p.snow_vis.max(0.05) } else { 1.0 };
        let flakes_k = if p.snow_flakes > 0.0 { p.snow_flakes } else { 1.0 };
        let snow_vis_base = 12000.0 * 30f64.powf(-amount);
        let snow_sigma = if snow { 3.912 / (snow_vis_base * vis_k) } else { 0.0 };
        let flake_d = 0.003 + 0.004 * amount;
        let flakes_per_m3 = if snow { 3.912 / snow_vis_base } else { 0.0 } / (std::f64::consts::PI * flake_d * flake_d) * flakes_k;
        // the camera's GL projection (three PerspectiveCamera; near/far only reach clip z)
        let tv = (lens.vfov * 0.5).tan();
        let proj = gl_projection(lens, w as f64 / h as f64);
        let cam_rot = DMat3::from_cols(cam.x_axis.truncate().normalize(), cam.y_axis.truncate().normalize(), cam.z_axis.truncate().normalize());
        let basis = if p.enu_basis.len() == 9 { DMat3::from_cols_slice(&p.enu_basis) } else { DMat3::IDENTITY };
        let e2v = cam_rot.transpose() * basis;
        // the distant volume's frame: a fixed 0.1 degree cell, as the app
        let pos = cam.w_axis.truncate();
        let len = pos.length().max(1.0);
        let (lat, lon) = ((pos.z / len).asin().to_degrees(), pos.y.atan2(pos.x).to_degrees());
        let anchor = crate::engine::geodetic_to_ecef((lon * 10.0).round() / 10.0, (lat * 10.0).round() / 10.0, 0.0);
        let [e, nn, up] = crate::engine::enu_at(anchor);
        let r = DMat3::from_cols(e, nn, up).transpose();
        let v2e = r * cam_rot;
        let ce: DVec3 = r * (pos - anchor);
        let ground_z = if p.agl > 0.5 { ce.z - p.agl } else { 0.0 };
        let dt = p.time - self.env_time;
        let alpha = if dt.is_finite() && dt >= 0.0 && dt < 0.5 { 1.0 - (-dt / 0.2).exp() } else { 1.0 };
        self.env_time = p.time;
        let f3 = |v: DVec3, x: f64| [v.x as f32, v.y as f32, v.z as f32, x as f32];
        let run = p.run.unwrap_or([p.wind[0] * p.time, p.wind[1] * p.time]);
        let base = PrecipU {
            cam_local: [p.cam_local[0] as f32, p.cam_local[1] as f32, p.cam_local[2] as f32, p.time as f32],
            fall: [p.wind[0] as f32, p.wind[1] as f32, -fall as f32, p.shutter as f32],
            cam_vel: [p.cam_vel[0] as f32, p.cam_vel[1] as f32, p.cam_vel[2] as f32, (if snow { flake_d } else { 0.0012 + 0.0018 * amount }) as f32],
            e2v0: f3(e2v.x_axis, 0.0), e2v1: f3(e2v.y_axis, 0.0), e2v2: f3(e2v.z_axis, 0.0),
            proj: proj.as_mat4().to_cols_array(),
            res: [w as f32, h as f32, p.coc_k as f32, p.focus_dist.max(0.3) as f32],
            flags: [if snow { 1.0 } else { 0.0 }, 1.0, if snow { 0.0 } else { p.rain as f32 }, snow_sigma as f32],
            v2e0: f3(v2e.x_axis, 0.0), v2e1: f3(v2e.y_axis, 0.0), v2e2: f3(v2e.z_axis, 0.0),
            cam_enu: f3(ce, ground_z),
            wind: [p.wind[0] as f32, p.wind[1] as f32, 1.0, (2.0 * tv / h.max(1) as f64) as f32],
            misc: [alpha as f32, run[0] as f32, run[1] as f32, 0.0],
            proj_inv: proj.inverse().as_mat4().to_cols_array(),
            box_: [0.0, 0.0, 0.0, if snow { 0.0 } else { ((amount - 0.6) / 0.4).max(0.0).powi(2) as f32 }],
            ..Default::default()
        };
        // nested boxes around the camera (snow: shells at the real flake density)
        let snow_boxes = [[7.0, 7.0, 6.0], [24.0, 24.0, 16.0], [80.0, 80.0, 44.0f64]];
        let layers: Vec<([f64; 3], f64)> = if snow {
            snow_boxes.iter().map(|b| (*b, (flakes_per_m3 * b[0] * b[1] * b[2] / COUNT as f64).min(1.0))).collect()
        } else {
            vec![([12.0, 12.0, 10.0], (amount * amount * 1.1).min(1.0)), ([36.0, 36.0, 28.0], (amount * 1.2).min(1.0)), ([110.0, 110.0, 60.0], amount.powf(1.5).min(1.0))]
        };
        let mut drawn = [false; 3];
        for (i, (b, d)) in layers.iter().enumerate() {
            let mut u = base;
            let vol = b[0] * b[1] * b[2];
            let represent = if snow { (flakes_per_m3 * vol / (COUNT as f64 * d)).clamp(1.0, 4.0) } else { (600.0 * amount * vol / (COUNT as f64 * d)).clamp(1.0, 10.0) };
            let inner = if snow && i > 0 { Some(snow_boxes[i - 1]) } else { None };
            u.box_ = [b[0] as f32, b[1] as f32, b[2] as f32, base.box_[3]];
            u.layer = [i as f32 * 0.37, i as f32 * 0.61, i as f32 * 0.23, *d as f32];
            u.inner = [inner.map(|v| v[0] / 2.0).unwrap_or(0.0) as f32, inner.map(|v| v[1] / 2.0).unwrap_or(0.0) as f32, inner.map(|v| v[2] / 2.0).unwrap_or(0.0) as f32, represent as f32];
            queue.write_buffer(&self.ubuf, SLOT * i as u64, bytemuck::bytes_of(&u));
            drawn[i] = amount > 0.001 && *d > 0.002;
        }
        queue.write_buffer(&self.ubuf, SLOT * 3, bytemuck::bytes_of(&base));
        let pv = self.particles.create_view(&Default::default());
        let dv = self.dummy.create_view(&Default::default());
        let e_prev = self.env[self.env_idx].create_view(&Default::default());
        self.env_idx ^= 1;
        let e_cur = self.env[self.env_idx].create_view(&Default::default());
        let bind = |parts: &wgpu::TextureView, env: &wgpu::TextureView, prev: &wgpu::TextureView| -> wgpu::BindGroup {
            fn tv(b: u32, v: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> { wgpu::BindGroupEntry { binding: b, resource: wgpu::BindingResource::TextureView(v) } }
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &self.ubuf, offset: 0, size: wgpu::BufferSize::new(std::mem::size_of::<PrecipU>() as u64) }) },
                    tv(1, frame), tv(2, vz), tv(3, parts), tv(4, env), tv(5, prev),
                    wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                ],
            })
        };
        fn clear(view: &wgpu::TextureView) -> wgpu::RenderPassColorAttachment<'_> { wgpu::RenderPassColorAttachment { view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } } }
        {
            let bg = bind(&dv, &dv, &dv);
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("precip particles"), color_attachments: &[Some(clear(&pv))], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(&self.particle_pipeline);
            rp.set_vertex_buffer(0, self.seeds.slice(..));
            for i in 0..3 {
                if !drawn[i] { continue; }
                rp.set_bind_group(0, &bg, &[(SLOT * i as u64) as u32]);
                rp.draw(0..6, 0..COUNT as u32);
            }
        }
        if amount > 0.001 {
            let bg = bind(&pv, &dv, &e_prev);
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("precip env"), color_attachments: &[Some(clear(&e_cur))], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(&self.env_pipeline);
            rp.set_bind_group(0, &bg, &[(SLOT * 3) as u32]);
            rp.draw(0..3, 0..1);
        }
        {
            let ov = self.out.create_view(&Default::default());
            let bg = bind(&pv, &e_cur, &e_cur);
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("precip comp"), color_attachments: &[Some(clear(&ov))], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(&self.comp_pipeline);
            rp.set_bind_group(0, &bg, &[(SLOT * 3) as u32]);
            rp.draw(0..3, 0..1);
        }
    }
}
