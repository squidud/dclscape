//! Lightning (the app's LightningPass): strikes from the timeline time and the project seed,
//! the flash's light on the scene and the sky (added in the light pass, per sub-frame), and
//! the cloud-to-ground channels with their reflection in water (drawn over the averaged frame,
//! after the water). See bolt.wgsl.

use glam::{DMat3, DMat4, DVec3};
use serde::Deserialize;
use std::collections::HashMap;

const SHADER: &str = include_str!("bolt.wgsl");

/// a strike as the app placed it (where it struck, fixed in the world)
#[derive(Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StrikeJob {
    pub id: f64,
    pub t0: f64,
    pub ground: bool,
    /// strike point, tileset frame (ECEF m)
    pub pos: [f64; 3],
    /// the strike's ENU -> tileset rotation, column-major 3x3
    pub basis: Vec<f64>,
}

/// the app's LightningPass params this frame
#[derive(Deserialize, serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LightningJob {
    /// the keyframable rate, 0..1
    pub rate: f64,
    pub seed: f64,
    /// camera height above ground (m)
    pub agl: f64,
    /// cd/m^2 -> scene units
    pub cd_units: f64,
    /// timeline seconds at the frame (the shutter's centre)
    pub time: f64,
    /// frames per second (sub-frame times from the shutter fraction)
    pub fps: f64,
    /// the app's strikes (none = the engine places new ones itself, as the app does)
    pub strikes: Option<Vec<StrikeJob>>,
}

struct Strike {
    id: f64,
    t0: f64,
    ground: bool,
    pos: DVec3,
    basis: DMat3,
    segs: Vec<[f64; 8]>,
}

fn hash(n: f64) -> f64 { let x = (n * 127.1 + 311.7).sin() * 43758.5453; x - x.floor() }

/// brightness envelope of a flash, t seconds after it began (peak 1)
fn envelope(t: f64, id: f64) -> f64 {
    if !(0.0..=0.9).contains(&t) { return 0.0; }
    let n = 2 + (hash(id * 3.1) * 3.0).floor() as i32;
    let (mut e, mut at) = (0.0, 0.0);
    for i in 0..n {
        let amp = if i == 0 { 1.0 } else { 0.4 + 0.5 * hash(id * 7.7 + i as f64) };
        let dt = t - at;
        if dt >= 0.0 { e += amp * (-dt / 0.014).exp() + 0.08 * amp * if dt < 0.12 { 1.0 - dt / 0.12 } else { 0.0 }; }
        at += 0.04 + 0.12 * hash(id * 5.3 + i as f64);
    }
    e.min(1.4)
}

/// the channel (local ENU m): x0 y0 z0 x1 y1 z1 width brightness
fn make_channel(id: f64, top: f64) -> Vec<[f64; 8]> {
    let mut segs = Vec::new();
    let mut r = id * 13.7;
    let mut rnd = || { r += 1.618; hash(r) };
    let start = [(rnd() - 0.5) * 600.0, (rnd() - 0.5) * 600.0, top];
    let mut pts: Vec<[f64; 3]> = vec![start, [0.0, 0.0, 0.0]];
    for _ in 0..7 {
        let mut next = vec![pts[0]];
        for i in 0..pts.len() - 1 {
            let (a, b) = (pts[i], pts[i + 1]);
            let len = ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2) + (b[2] - a[2]).powi(2)).sqrt();
            let j = len * 0.22;
            // JS evaluates the array literal's elements in order
            let x = (a[0] + b[0]) / 2.0 + (rnd() - 0.5) * j;
            let y = (a[1] + b[1]) / 2.0 + (rnd() - 0.5) * j;
            let z = (a[2] + b[2]) / 2.0 + (rnd() - 0.5) * j * 0.3;
            next.push([x, y, z]);
            next.push(b);
        }
        pts = next;
    }
    for i in 0..pts.len() - 1 {
        let (a, b) = (pts[i], pts[i + 1]);
        segs.push([a[0], a[1], a[2], b[0], b[1], b[2], 6.0, 1.0]);
    }
    let nb = 3 + (rnd() * 4.0).floor() as i32;
    for _ in 0..nb {
        let mut p = pts[(rnd() * pts.len() as f64 * 0.7).floor() as usize];
        let ang = rnd() * std::f64::consts::PI * 2.0;
        let len = 150.0 + rnd() * 450.0;
        let steps = 12 + (rnd() * 14.0).floor() as i32;
        let br = 0.25 + rnd() * 0.35;
        for s in 0..steps {
            let step = len / steps as f64;
            let qx = p[0] + ang.cos() * step * 0.7 + (rnd() - 0.5) * step;
            let qy = p[1] + ang.sin() * step * 0.7 + (rnd() - 0.5) * step;
            let qz = p[2] - step * (0.6 + rnd() * 0.5);
            let q = [qx, qy, qz];
            if q[2] < 30.0 { break; }
            segs.push([p[0], p[1], p[2], q[0], q[1], q[2], 3.0, br * (1.0 - s as f64 / steps as f64)]);
            p = q;
        }
    }
    segs
}

/// the flash's light at one sub-frame: world direction to the glow, ground lux, sky cd/m^2, sky fill
#[derive(Clone, Copy, Default)]
pub struct Flash { pub dir: DVec3, pub lux: f64, pub sky: f64, pub fill: f64 }

/// the storm across frames (strikes stay where they struck)
#[derive(Default)]
pub struct Storm { strikes: HashMap<i64, Strike> }

fn key(id: f64) -> i64 { id.round() as i64 }

impl Storm {
    /// flashes active at time t: (id, t0, ground)
    fn active(job: &LightningJob, t: f64) -> Vec<(f64, f64, bool)> {
        let rate = job.rate.max(0.0).powf(1.5) * 0.5;
        let mut out = Vec::new();
        let k0 = t.floor() as i64;
        for k in (k0 - 1)..=k0 {
            let id = k as f64 * 7919.0 + job.seed * 104729.0;
            if hash(id) >= rate { continue; }
            let t0 = k as f64 + hash(id * 1.37) * 0.9;
            if t - t0 >= 0.0 && t - t0 < 0.9 { out.push((id, t0, hash(id * 2.71) < 0.4)); }
        }
        out
    }

    fn place(job: &LightningJob, id: f64, t0: f64, ground: bool, cam: &DMat4) -> Strike {
        let cam_pos = cam.w_axis.truncate();
        let [east, north, up] = crate::engine::enu_at(cam_pos);
        let fwd = -cam.z_axis.truncate().normalize();
        let hd = fwd.dot(east).atan2(fwd.dot(north));
        let in_view = hash(id * 4.4) < 0.6;
        let bearing = if in_view { hd + (hash(id * 6.1) - 0.5) * 1.0 } else { hash(id * 6.1) * std::f64::consts::PI * 2.0 };
        let dist = 1500.0 + hash(id * 8.3).powf(1.5) * 10000.0;
        let pos = cam_pos + east * (bearing.sin() * dist) + north * (bearing.cos() * dist) - up * job.agl.max(0.0);
        let [e2, n2, u2] = crate::engine::enu_at(pos);
        let top = 1200.0 + hash(id * 9.9) * 800.0;
        Strike { id, t0, ground, pos, basis: DMat3::from_cols(e2, n2, u2), segs: if ground { make_channel(id, top) } else { Vec::new() } }
    }

    /// this frame's strikes at the sub-frame times `ts` (cameras `cams`: camera -> tileset frame);
    /// returns each sub-frame's flash
    pub fn frame(&mut self, job: &LightningJob, ts: &[f64], cams: &[DMat4]) -> Vec<Flash> {
        if let Some(list) = &job.strikes {
            for s in list {
                let basis = if s.basis.len() == 9 { DMat3::from_cols_slice(&s.basis) } else { DMat3::IDENTITY };
                let top = 1200.0 + hash(s.id * 9.9) * 800.0;
                self.strikes.insert(key(s.id), Strike { id: s.id, t0: s.t0, ground: s.ground, pos: DVec3::from(s.pos), basis, segs: if s.ground { make_channel(s.id, top) } else { Vec::new() } });
            }
        }
        let mut live_any: Vec<i64> = Vec::new();
        let mut out = Vec::with_capacity(ts.len());
        for (i, &t) in ts.iter().enumerate() {
            let cam = &cams[i.min(cams.len() - 1)];
            let live = if job.rate > 0.0 { Self::active(job, t) } else { Vec::new() };
            let cam_pos = cam.w_axis.truncate();
            let up = crate::engine::enu_at(cam_pos)[2];
            let mut f = Flash { dir: -cam.z_axis.truncate().normalize(), ..Default::default() };
            for (id, t0, ground) in live {
                let k = key(id);
                if !live_any.contains(&k) { live_any.push(k); }
                let s = self.strikes.entry(k).or_insert_with(|| Self::place(job, id, t0, ground, cam));
                let env = envelope(t - s.t0, id);
                if env <= 0.0 { continue; }
                let d = cam_pos.distance(s.pos);
                let kk = (if s.ground { 1.0 } else { 0.5 }) * env;
                let fall = (5000.0 / d.max(800.0)).powi(2);
                f.lux += kk * 4.0 * fall.min(25.0);
                let sky_k = kk * fall.min(20.0);
                if sky_k * 60.0 > f.sky {
                    f.sky = sky_k * 60.0;
                    f.dir = (s.pos + up * 1400.0 - cam_pos).normalize();
                }
                f.fill += sky_k * 3.0;
            }
            out.push(f);
        }
        self.strikes.retain(|k, _| live_any.contains(k));
        out
    }

    /// the channels' triangles for the last sub-frame camera, brightness averaged over the
    /// sub-frames: per vertex pa(3) pb(3) corner(2) width brightness mirror preal(3), view space
    pub fn bolts(&self, job: &LightningJob, ts: &[f64], cam: &DMat4) -> Vec<f32> {
        let view = cam.inverse();
        let cam_pos = cam.w_axis.truncate();
        let mut v = Vec::new();
        for s in self.strikes.values() {
            if !s.ground { continue; }
            let env = ts.iter().map(|&t| envelope(t - s.t0, s.id)).sum::<f64>() / ts.len().max(1) as f64;
            if env <= 0.0 { continue; }
            let bright = env * 4e5;
            let d = cam_pos.distance(s.pos);
            let agl = job.agl.max(0.0);
            let cos_i = agl / agl.hypot(d);
            let fres = (0.02 + 0.98 * (1.0 - cos_i).powi(5)) * 0.45;
            let to_view = |x: f64, y: f64, z: f64| view.transform_point3(s.basis * DVec3::new(x, y, z) + s.pos);
            for m in 0..2 {
                let zs = if m == 1 { -1.0 } else { 1.0 };
                for g in &s.segs {
                    let a = to_view(g[0], g[1], g[2] * zs);
                    let b = to_view(g[3], g[4], g[5] * zs);
                    let ra = to_view(g[0], g[1], g[2]);
                    let rb = to_view(g[3], g[4], g[5]);
                    let w = g[6] * if m == 1 { 5.0 } else { 1.0 };
                    let br = g[7] * bright * if m == 1 { fres } else { 1.0 };
                    for (cx, cy) in [(0.0, -1.0), (0.0, 1.0), (1.0, 1.0), (0.0, -1.0), (1.0, 1.0), (1.0, -1.0f64)] {
                        let r = if cx == 0.0 { ra } else { rb };
                        v.extend_from_slice(&[a.x as f32, a.y as f32, a.z as f32, b.x as f32, b.y as f32, b.z as f32, cx as f32, cy as f32, w as f32, br as f32, m as f32, r.x as f32, r.y as f32, r.z as f32]);
                    }
                }
            }
        }
        v
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
struct BoltU {
    proj: [f32; 16],
    // width, height, time, scale (cdUnits x pre-exposure)
    res: [f32; 4],
}

/// draws the channels additively into the frame
pub struct Bolts {
    pipeline: wgpu::RenderPipeline,
    comp: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    target: wgpu::Texture,
    dummy: wgpu::Texture,
}

impl Bolts {
    pub fn new(device: &wgpu::Device, w: u32, h: u32) -> Bolts {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("bolts"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
        let vf = wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT;
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("bolts"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: vf, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: vf, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: false }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: vf, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: false }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None },
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout], push_constant_ranges: &[] });
        let add = wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add };
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("bolts"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &module, entry_point: Some("vs_bolt"), compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout { array_stride: 56, step_mode: wgpu::VertexStepMode::Vertex, attributes: &wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3, 2 => Float32x2, 3 => Float32, 4 => Float32, 5 => Float32, 6 => Float32x3] }],
            },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_bolt"), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: Some(wgpu::BlendState { color: add, alpha: add }), write_mask: wgpu::ColorWrites::ALL })] }),
            multiview: None,
            cache: None,
        });
        let comp = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("bolts comp"),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_full"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_comp"), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: wgpu::TextureFormat::Rgba16Float, blend: Some(wgpu::BlendState { color: add, alpha: add }), write_mask: wgpu::ColorWrites::ALL })] }),
            multiview: None,
            cache: None,
        });
        let ubuf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("bolts"), size: std::mem::size_of::<BoltU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let t = |w: u32, h: u32| device.create_texture(&wgpu::TextureDescriptor {
            label: Some("bolt target"), size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba16Float, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
        });
        Bolts { pipeline, comp, layout, ubuf, target: t(w, h), dummy: t(1, 1) }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn run(&self, device: &wgpu::Device, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, frame: &wgpu::TextureView, vz: &wgpu::TextureView, verts: &[f32], lens: crate::gpu::Lens, w: u32, h: u32, time: f64, scale: f64) {
        use wgpu::util::DeviceExt;
        if verts.is_empty() { return; }
        let proj = crate::precip::gl_projection(lens, w as f64 / h as f64);
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&BoltU { proj: proj.as_mat4().to_cols_array(), res: [w as f32, h as f32, time as f32, scale as f32] }));
        let vb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("bolt verts"), contents: bytemuck::cast_slice(verts), usage: wgpu::BufferUsages::VERTEX });
        let tv = self.target.create_view(&Default::default());
        let dv = self.dummy.create_view(&Default::default());
        let bind = |b: &wgpu::TextureView| device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None, layout: &self.layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() }, wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(vz) }, wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(b) }],
        });
        {
            let bg = bind(&dv);
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("bolts"), color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &tv, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
            rp.set_pipeline(&self.pipeline);
            rp.set_bind_group(0, &bg, &[]);
            rp.set_vertex_buffer(0, vb.slice(..));
            rp.draw(0..(verts.len() / 14) as u32, 0..1);
        }
        let bg = bind(&tv);
        let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("bolts comp"), color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: frame, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        rp.set_pipeline(&self.comp);
        rp.set_bind_group(0, &bg, &[]);
        rp.draw(0..3, 0..1);
    }
}
