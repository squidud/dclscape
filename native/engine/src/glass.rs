//! Windows found by the app's window model (test, dev builds only): the looks the app recorded are
//! laid over each sub-frame's G-buffer (glass.wgsl), for the reflections and the night lights, and each
//! frame has a panorama of the city around the camera for the panes to mirror.

use glam::{DMat4, DVec3};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};

/// a look's maps: glass 480 x 360 r8, shape 120 x 90 rgba8, window middles 240 x 180 rg8
const GLASS: (u32, u32, u32) = (480, 360, 1);
const SHAPE: (u32, u32, u32) = (120, 90, 4);
const PANES: (u32, u32, u32) = (240, 180, 2);
const fn bytes(m: (u32, u32, u32)) -> usize { (m.0 * m.1 * m.2) as usize }
const LOOK: usize = bytes(GLASS) + bytes(SHAPE) + bytes(PANES);
/// looks on the card at once, and how far off a wall still has its own windows (glassMarks.ts MAX, FAR)
const MAX: usize = 512;
const REACH: f64 = 650.0 + 80.0;

#[derive(Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GlassJob {
    /// the looks' maps, `per_file` in each file, one after the other
    pub files: Vec<String>,
    pub per_file: usize,
    /// each look's middle (3) and the way it looks (3), in the map frame (metres east, north, up)
    pub looks: Vec<[f64; 6]>,
    /// map frame -> tileset frame, column-major
    pub map_to_tiles: Vec<f64>,
    /// per frame: what the panes mirror (a WebP, value = sqrt(radiance / scale), rows from straight down up)
    pub mirrors: Vec<Option<MirrorJob>>,
}
#[derive(Deserialize, serde::Serialize, Clone)]
pub struct MirrorJob { pub file: String, pub scale: f64 }

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct GlassU { vp: [f32; 16], inv_vp: [f32; 16], r: [[f32; 4]; 3], cam: [f32; 4], size: [f32; 4] }

pub struct Glass {
    job: GlassJob,
    /// map axes in the tileset frame, and the map's origin there
    axes: [DVec3; 3],
    origin: DVec3,
    slots: HashMap<usize, u32>,
    free: Vec<u32>,
    maps: [wgpu::Texture; 3],
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    sampler: wgpu::Sampler,
    boxes: wgpu::Buffer,
    now: Vec<usize>,
    pub mirror: Option<wgpu::TextureView>,
    targets: Option<(u32, u32, [wgpu::TextureView; 2])>,
}

pub const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

impl Glass {
    pub fn new(device: &wgpu::Device, job: GlassJob) -> anyhow::Result<Glass> {
        anyhow::ensure!(job.map_to_tiles.len() == 16 && job.per_file > 0, "glass: bad job");
        let m = DMat4::from_cols_slice(&job.map_to_tiles);
        let layers = job.looks.len().clamp(1, MAX) as u32;
        let tex = |s: (u32, u32, u32), format| device.create_texture(&wgpu::TextureDescriptor {
            label: Some("glass looks"), size: wgpu::Extent3d { width: s.0, height: s.1, depth_or_array_layers: layers }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format, usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST, view_formats: &[],
        });
        let maps = [tex(GLASS, wgpu::TextureFormat::R8Unorm), tex(SHAPE, wgpu::TextureFormat::Rgba8Unorm), tex(PANES, wgpu::TextureFormat::Rg8Unorm)];
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("glass"), source: wgpu::ShaderSource::Wgsl(include_str!("glass.wgsl").into()) });
        let frag = wgpu::ShaderStages::FRAGMENT;
        let t = |b: u32, sample_type, view_dimension| wgpu::BindGroupLayoutEntry { binding: b, visibility: frag, ty: wgpu::BindingType::Texture { sample_type, view_dimension, multisampled: false }, count: None };
        let (f, nf) = (wgpu::TextureSampleType::Float { filterable: true }, wgpu::TextureSampleType::Float { filterable: false });
        let (d2, arr) = (wgpu::TextureViewDimension::D2, wgpu::TextureViewDimension::D2Array);
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("glass"), entries: &[
            wgpu::BindGroupLayoutEntry { binding: 0, visibility: frag | wgpu::ShaderStages::VERTEX, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
            t(1, wgpu::TextureSampleType::Depth, d2), t(2, nf, d2), t(3, f, arr), t(4, nf, arr), t(5, nf, arr),
            wgpu::BindGroupLayoutEntry { binding: 6, visibility: frag, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
        ] });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout], push_constant_ranges: &[] });
        let one = wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add };
        let target = Some(wgpu::ColorTargetState { format: FORMAT, blend: Some(wgpu::BlendState { color: one, alpha: one }), write_mask: wgpu::ColorWrites::ALL });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("glass"), layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_box"), compilation_options: Default::default(), buffers: &[wgpu::VertexBufferLayout {
                array_stride: 32, step_mode: wgpu::VertexStepMode::Instance, attributes: &wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4],
            }] },
            // the far sides: each box once, also from inside it
            primitive: wgpu::PrimitiveState { cull_mode: Some(wgpu::Face::Front), ..Default::default() },
            depth_stencil: None, multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_marks"), compilation_options: Default::default(), targets: &[target.clone(), target] }),
            multiview: None, cache: None,
        });
        Ok(Glass {
            axes: [m.x_axis.truncate().normalize(), m.y_axis.truncate().normalize(), m.z_axis.truncate().normalize()], origin: m.w_axis.truncate(),
            slots: HashMap::new(), free: (0..layers).rev().collect(), maps, pipeline, layout,
            ubuf: device.create_buffer(&wgpu::BufferDescriptor { label: Some("glass"), size: std::mem::size_of::<GlassU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }),
            sampler: device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() }),
            boxes: device.create_buffer(&wgpu::BufferDescriptor { label: Some("glass boxes"), size: MAX as u64 * 32, usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }),
            now: vec![], mirror: None, targets: None, job,
        })
    }

    fn to_map(&self, p: DVec3) -> DVec3 { let d = p - self.origin; DVec3::new(self.axes[0].dot(d), self.axes[1].dot(d), self.axes[2].dot(d)) }
    /// rows of a world direction -> the map frame
    pub fn axes(&self) -> [DVec3; 3] { self.axes }

    /// the nearest looks onto the card, and what the panes mirror; `origin`: the frame's (positions are relative to it)
    pub fn frame(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, f: usize, cam: DVec3, origin: DVec3) -> anyhow::Result<usize> {
        let eye = self.to_map(cam);
        let mut near: Vec<(f64, usize)> = self.job.looks.iter().enumerate().map(|(i, l)| (DVec3::new(l[0], l[1], l[2]).distance(eye), i)).filter(|x| x.0 < REACH).collect();
        near.sort_by(|a, b| a.0.total_cmp(&b.0));
        near.truncate(MAX);
        self.now = near.iter().map(|x| x.1).collect();
        let want: std::collections::HashSet<usize> = self.now.iter().copied().collect();
        let gone: Vec<usize> = self.slots.keys().copied().filter(|k| !want.contains(k)).collect();
        // (kept while there is room: the camera may come back to them)
        let need = self.now.iter().filter(|k| !self.slots.contains_key(k)).count();
        for k in gone.into_iter().take(need.saturating_sub(self.free.len())) { self.free.push(self.slots.remove(&k).unwrap()); }
        let mut buf = vec![0u8; LOOK];
        let mut open: HashMap<usize, std::fs::File> = HashMap::new();
        for &i in &self.now {
            if self.slots.contains_key(&i) { continue; }
            let slot = self.free.pop().ok_or_else(|| anyhow::anyhow!("glass: no room"))?;
            let n = i / self.job.per_file;
            let path = self.job.files.get(n).ok_or_else(|| anyhow::anyhow!("glass: look {i} has no file"))?;
            let file = match open.entry(n) { std::collections::hash_map::Entry::Occupied(e) => e.into_mut(), std::collections::hash_map::Entry::Vacant(e) => e.insert(std::fs::File::open(path).map_err(|e| anyhow::anyhow!("glass {path}: {e}"))?) };
            file.seek(SeekFrom::Start(((i % self.job.per_file) * LOOK) as u64))?;
            file.read_exact(&mut buf).map_err(|e| anyhow::anyhow!("glass {path}: {e}"))?;
            let mut at = 0;
            for (t, s) in self.maps.iter().zip([GLASS, SHAPE, PANES]) {
                queue.write_texture(
                    wgpu::TexelCopyTextureInfo { texture: t, mip_level: 0, origin: wgpu::Origin3d { x: 0, y: 0, z: slot }, aspect: wgpu::TextureAspect::All },
                    &buf[at..at + bytes(s)], wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(s.0 * s.2), rows_per_image: Some(s.1) },
                    wgpu::Extent3d { width: s.0, height: s.1, depth_or_array_layers: 1 });
                at += bytes(s);
            }
            self.slots.insert(i, slot);
        }
        let o = self.to_map(origin);
        let inst: Vec<[f32; 8]> = self.now.iter().map(|i| {
            let l = self.job.looks[*i];
            [(l[0] - o.x) as f32, (l[1] - o.y) as f32, (l[2] - o.z) as f32, self.slots[i] as f32, l[3] as f32, l[4] as f32, l[5] as f32, 0.0]
        }).collect();
        queue.write_buffer(&self.boxes, 0, bytemuck::cast_slice(&inst));
        self.mirror = match self.job.mirrors.get(f.min(self.job.mirrors.len().saturating_sub(1))).and_then(|m| m.as_ref()) {
            Some(m) => Some(Self::panorama(device, queue, m)?),
            None => None,
        };
        Ok(self.now.len())
    }

    fn panorama(device: &wgpu::Device, queue: &wgpu::Queue, m: &MirrorJob) -> anyhow::Result<wgpu::TextureView> {
        use wgpu::util::DeviceExt;
        let b = std::fs::read(&m.file).map_err(|e| anyhow::anyhow!("glass {}: {e}", m.file))?;
        let img = image::load_from_memory(&b).map_err(|e| anyhow::anyhow!("glass {}: {e}", m.file))?.to_rgba8();
        let half: Vec<u16> = (0..256).map(|v| crate::gpu::f16_bits(((v as f64 / 255.0).powi(2) * m.scale).min(60000.0) as f32)).collect();
        let px: Vec<u16> = img.as_raw().chunks_exact(4).flat_map(|p| [half[p[0] as usize], half[p[1] as usize], half[p[2] as usize], 0x3c00]).collect();
        Ok(device.create_texture_with_data(queue, &wgpu::TextureDescriptor {
            label: Some("glass mirror"), size: wgpu::Extent3d { width: img.width(), height: img.height(), depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: FORMAT, usage: wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
        }, wgpu::util::TextureDataOrder::LayerMajor, bytemuck::cast_slice(&px)).create_view(&Default::default()))
    }

    /// the two target maps, at least this big
    pub fn views(&mut self, device: &wgpu::Device, w: u32, h: u32) -> [wgpu::TextureView; 2] {
        if self.targets.as_ref().is_none_or(|t| t.0 != w || t.1 != h) {
            let mk = || device.create_texture(&wgpu::TextureDescriptor {
                label: Some("glass marks"), size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: FORMAT,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
            }).create_view(&Default::default());
            self.targets = Some((w, h, [mk(), mk()]));
        }
        self.targets.as_ref().unwrap().2.clone()
    }

    /// `vp`: frame-relative world -> piece clip; `cam`: the sub-frame's camera; pw x ph: the piece with its margin
    #[allow(clippy::too_many_arguments)]
    pub fn draw(&self, device: &wgpu::Device, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, vp: &DMat4, cam: DVec3, origin: DVec3, px_angle: f64, pw: u32, ph: u32, depth: &wgpu::TextureView, normal: &wgpu::TextureView) {
        let Some((_, _, out)) = self.targets.as_ref() else { return };
        // (positions relative to the frame's origin in both frames: only the rotation is left)
        let row = |v: DVec3| [v.x as f32, v.y as f32, v.z as f32, 0.0];
        let c = cam - origin;
        let u = GlassU {
            vp: vp.as_mat4().to_cols_array(), inv_vp: vp.inverse().as_mat4().to_cols_array(), r: self.axes.map(row),
            cam: [self.axes[0].dot(c) as f32, self.axes[1].dot(c) as f32, self.axes[2].dot(c) as f32, px_angle as f32],
            size: [pw as f32, ph as f32, 12f32.to_radians().cos(), 0.0],
        };
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&u));
        let maps: Vec<wgpu::TextureView> = self.maps.iter().map(|t| t.create_view(&wgpu::TextureViewDescriptor { dimension: Some(wgpu::TextureViewDimension::D2Array), ..Default::default() })).collect();
        fn tv(b: u32, v: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> { wgpu::BindGroupEntry { binding: b, resource: wgpu::BindingResource::TextureView(v) } }
        let bind = device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.layout, entries: &[
            wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() }, tv(1, depth), tv(2, normal), tv(3, &maps[0]), tv(4, &maps[1]), tv(5, &maps[2]),
            wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::Sampler(&self.sampler) },
        ] });
        let at = |view| Some(wgpu::RenderPassColorAttachment { view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } });
        let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("glass"), color_attachments: &[at(&out[0]), at(&out[1])], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        rp.set_viewport(0.0, 0.0, pw as f32, ph as f32, 0.0, 1.0);
        rp.set_pipeline(&self.pipeline);
        rp.set_bind_group(0, &bind, &[]);
        rp.set_vertex_buffer(0, self.boxes.slice(..));
        rp.draw(0..36, 0..self.now.len() as u32);
    }
}
