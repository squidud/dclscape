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
/// Looks on the card at once: the nearest whole, the others at half size, in arrays of this many layers. Every wall the
/// app found anywhere along the shot is used in every frame that shows it: with only the nearest 512 (2026-12-24) each
/// building swapped a drawn pattern of lights for its own windows as the camera came within 200 m.
const TIERS: [(usize, u32); 4] = [(1024, 1), (2048, 2), (2048, 2), (2048, 2)];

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

/// one array of looks, all the same size (full, or `down` times smaller)
struct Tier {
    down: u32,
    room: usize,
    slots: HashMap<usize, u32>,
    free: Vec<u32>,
    maps: [wgpu::Texture; 3],
    boxes: wgpu::Buffer,
    now: Vec<usize>,
}

pub struct Glass {
    job: GlassJob,
    /// map axes in the tileset frame, and the map's origin there
    axes: [DVec3; 3],
    origin: DVec3,
    tiers: Vec<Tier>,
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    sampler: wgpu::Sampler,
    /// from here on (m) walls with windows of their own had no room; they fade out before it
    pub reach: f64,
    pub mirror: Option<wgpu::TextureView>,
    targets: Option<(u32, u32, [wgpu::TextureView; 2])>,
}

pub const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

impl Glass {
    pub fn new(device: &wgpu::Device, job: GlassJob) -> anyhow::Result<Glass> {
        anyhow::ensure!(job.map_to_tiles.len() == 16 && job.per_file > 0, "glass: bad job");
        let m = DMat4::from_cols_slice(&job.map_to_tiles);
        let most = device.limits().max_texture_array_layers as usize;
        let mut left = job.looks.len().max(1);
        let mut tiers = vec![];
        for (n, down) in TIERS {
            let room = left.min(n).min(most);
            if room == 0 { break; }
            left -= room;
            let tex = |s: (u32, u32, u32), format| device.create_texture(&wgpu::TextureDescriptor {
                label: Some("glass looks"), size: wgpu::Extent3d { width: s.0 / down, height: s.1 / down, depth_or_array_layers: room as u32 }, mip_level_count: 1, sample_count: 1,
                dimension: wgpu::TextureDimension::D2, format, usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST, view_formats: &[],
            });
            tiers.push(Tier {
                down, room, slots: HashMap::new(), free: (0..room as u32).rev().collect(), now: vec![],
                maps: [tex(GLASS, wgpu::TextureFormat::R8Unorm), tex(SHAPE, wgpu::TextureFormat::Rgba8Unorm), tex(PANES, wgpu::TextureFormat::Rg8Unorm)],
                boxes: device.create_buffer(&wgpu::BufferDescriptor { label: Some("glass boxes"), size: room as u64 * 32, usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }),
            });
        }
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
            tiers, reach: f64::INFINITY, pipeline, layout,
            ubuf: device.create_buffer(&wgpu::BufferDescriptor { label: Some("glass"), size: std::mem::size_of::<GlassU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }),
            sampler: device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() }),
            mirror: None, targets: None, job,
        })
    }

    fn to_map(&self, p: DVec3) -> DVec3 { let d = p - self.origin; DVec3::new(self.axes[0].dot(d), self.axes[1].dot(d), self.axes[2].dot(d)) }
    /// rows of a world direction -> the map frame
    pub fn axes(&self) -> [DVec3; 3] { self.axes }

    /// the looks this frame can see onto the card, and what the panes mirror; `origin`: the frame's (positions are relative
    /// to it); `cams`: its sub-frames, `tan`: half the view's height and width at distance 1
    #[allow(clippy::too_many_arguments)]
    pub fn frame(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, f: usize, cams: &[DMat4], tan: (f64, f64), origin: DVec3) -> anyhow::Result<usize> {
        let eye = self.to_map(cams[0].w_axis.truncate());
        // (the pieces' margins and the walls' own size, generously)
        const SIZE: f64 = 75.0;
        let views: Vec<DMat4> = cams.iter().map(|c| c.inverse()).collect();
        let (gv, gh) = (tan.0 * 1.05, tan.1 * 1.05);
        let (nv, nh) = ((1.0 + gv * gv).sqrt(), (1.0 + gh * gh).sqrt());
        let mut near: Vec<(f64, usize)> = self.job.looks.iter().enumerate().filter_map(|(i, l)| {
            let at = DVec3::new(l[0], l[1], l[2]);
            let d = at.distance(eye);
            // a wall seen from behind shows nothing
            if d > 2.0 * SIZE && DVec3::new(l[3], l[4], l[5]).dot(at - eye) < -SIZE { return None; }
            let w = self.origin + self.axes[0] * at.x + self.axes[1] * at.y + self.axes[2] * at.z;
            let seen = views.iter().any(|v| {
                let p = v.transform_point3(w);
                let z = -p.z;
                z > -SIZE && p.y.abs() < z * gv + SIZE * nv && p.x.abs() < z * gh + SIZE * nh
            });
            seen.then_some((d, i))
        }).collect();
        near.sort_by(|a, b| a.0.total_cmp(&b.0));
        let room: usize = self.tiers.iter().map(|t| t.room).sum();
        self.reach = near.get(room).map_or(f64::INFINITY, |x| x.0);
        near.truncate(room);
        let o = self.to_map(origin);
        let mut buf = vec![0u8; LOOK];
        let mut open: HashMap<usize, std::fs::File> = HashMap::new();
        // each size has its own nearest-first share; the half-size ones keep to the array they are already in
        let first = self.tiers[0].room.min(near.len());
        let mut shares: Vec<Vec<usize>> = vec![vec![]; self.tiers.len()];
        shares[0] = near[..first].iter().map(|x| x.1).collect();
        let mut homeless = vec![];
        for (_, i) in &near[first..] {
            match (1..self.tiers.len()).find(|&t| self.tiers[t].slots.contains_key(i)) { Some(t) => shares[t].push(*i), None => homeless.push(*i) }
        }
        for i in homeless {
            let t = (1..self.tiers.len()).find(|&t| shares[t].len() < self.tiers[t].room).ok_or_else(|| anyhow::anyhow!("glass: no room"))?;
            shares[t].push(i);
        }
        for (tier, share) in self.tiers.iter_mut().zip(shares) {
            tier.now = share;
            let want: std::collections::HashSet<usize> = tier.now.iter().copied().collect();
            let gone: Vec<usize> = tier.slots.keys().copied().filter(|k| !want.contains(k)).collect();
            // (kept while there is room: the camera may come back to them)
            let need = tier.now.iter().filter(|k| !tier.slots.contains_key(k)).count();
            for k in gone.into_iter().take(need.saturating_sub(tier.free.len())) { tier.free.push(tier.slots.remove(&k).unwrap()); }
            let mut news: Vec<usize> = tier.now.iter().copied().filter(|k| !tier.slots.contains_key(k)).collect();
            news.sort_unstable(); // (in the order they lie in the files)
            for i in news {
                let slot = tier.free.pop().ok_or_else(|| anyhow::anyhow!("glass: no room"))?;
                let n = i / self.job.per_file;
                let path = self.job.files.get(n).ok_or_else(|| anyhow::anyhow!("glass: look {i} has no file"))?;
                let file = match open.entry(n) { std::collections::hash_map::Entry::Occupied(e) => e.into_mut(), std::collections::hash_map::Entry::Vacant(e) => e.insert(std::fs::File::open(path).map_err(|e| anyhow::anyhow!("glass {path}: {e}"))?) };
                file.seek(SeekFrom::Start(((i % self.job.per_file) * LOOK) as u64))?;
                file.read_exact(&mut buf).map_err(|e| anyhow::anyhow!("glass {path}: {e}"))?;
                let mut at = 0;
                for (k, (t, s)) in tier.maps.iter().zip([GLASS, SHAPE, PANES]).enumerate() {
                    let whole = &buf[at..at + bytes(s)];
                    // the glass is averaged; shapes and window middles are not things to mix
                    let small = (tier.down > 1).then(|| if k == 2 { shrink_panes(whole, s, tier.down) } else { shrink(whole, s, tier.down, k == 0) });
                    queue.write_texture(
                        wgpu::TexelCopyTextureInfo { texture: t, mip_level: 0, origin: wgpu::Origin3d { x: 0, y: 0, z: slot }, aspect: wgpu::TextureAspect::All },
                        small.as_deref().unwrap_or(whole), wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(s.0 / tier.down * s.2), rows_per_image: Some(s.1 / tier.down) },
                        wgpu::Extent3d { width: s.0 / tier.down, height: s.1 / tier.down, depth_or_array_layers: 1 });
                    at += bytes(s);
                }
                tier.slots.insert(i, slot);
            }
            let inst: Vec<[f32; 8]> = tier.now.iter().map(|i| {
                let l = self.job.looks[*i];
                [(l[0] - o.x) as f32, (l[1] - o.y) as f32, (l[2] - o.z) as f32, tier.slots[i] as f32, l[3] as f32, l[4] as f32, l[5] as f32, 0.0]
            }).collect();
            queue.write_buffer(&tier.boxes, 0, bytemuck::cast_slice(&inst));
        }
        self.mirror = match self.job.mirrors.get(f.min(self.job.mirrors.len().saturating_sub(1))).and_then(|m| m.as_ref()) {
            Some(m) => Some(Self::panorama(device, queue, m)?),
            None => None,
        };
        Ok(near.len())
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
        fn tv(b: u32, v: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> { wgpu::BindGroupEntry { binding: b, resource: wgpu::BindingResource::TextureView(v) } }
        let binds: Vec<wgpu::BindGroup> = self.tiers.iter().map(|tier| {
            let maps: Vec<wgpu::TextureView> = tier.maps.iter().map(|t| t.create_view(&wgpu::TextureViewDescriptor { dimension: Some(wgpu::TextureViewDimension::D2Array), ..Default::default() })).collect();
            device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.layout, entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() }, tv(1, depth), tv(2, normal), tv(3, &maps[0]), tv(4, &maps[1]), tv(5, &maps[2]),
                wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::Sampler(&self.sampler) },
            ] })
        }).collect();
        let at = |view| Some(wgpu::RenderPassColorAttachment { view, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store } });
        let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("glass"), color_attachments: &[at(&out[0]), at(&out[1])], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        rp.set_viewport(0.0, 0.0, pw as f32, ph as f32, 0.0, 1.0);
        rp.set_pipeline(&self.pipeline);
        for (tier, bind) in self.tiers.iter().zip(&binds) {
            if tier.now.is_empty() { continue; }
            rp.set_bind_group(0, bind, &[]);
            rp.set_vertex_buffer(0, tier.boxes.slice(..));
            rp.draw(0..36, 0..tier.now.len() as u32);
        }
    }
}

/// a map `down` times smaller: averaged, or each block's first texel as it is
fn shrink(b: &[u8], s: (u32, u32, u32), down: u32, average: bool) -> Vec<u8> {
    let (w, h, c, d) = (s.0 as usize, s.1 as usize, s.2 as usize, down as usize);
    let mut out = Vec::with_capacity(w / d * (h / d) * c);
    for y in 0..h / d { for x in 0..w / d { for k in 0..c {
        if average {
            let mut t = 0u32;
            for j in 0..d { for i in 0..d { t += b[((y * d + j) * w + x * d + i) * c + k] as u32; } }
            out.push(((t + (d * d / 2) as u32) / (d * d) as u32) as u8);
        } else { out.push(b[(y * d * w + x * d) * c + k]); }
    } } }
    out
}

/// window middles are measured from the middle of their own texel: from the bigger texel's middle instead, so that a
/// window falls in the same cell of lights at both sizes. (Of each block the first texel that has one.)
fn shrink_panes(b: &[u8], s: (u32, u32, u32), down: u32) -> Vec<u8> {
    let (w, h, d) = (s.0 as usize, s.1 as usize, down as usize);
    // glass.wgsl: 127 steps are 2.6 m; a texel is 60 / w m along the wall and 45 / h m up a view tilted by 12 degrees
    let step = [60.0 / w as f64 / 2.6 * 127.0, 45.0 / h as f64 / 12f64.to_radians().cos() / 2.6 * 127.0];
    let mut out = Vec::with_capacity(w / d * (h / d) * 2);
    for y in 0..h / d { for x in 0..w / d {
        let at = |i: usize, j: usize| ((y * d + j) * w + x * d + i) * 2;
        // (both 255 is a mark, not a middle: next to no glass around)
        let bare = |i: usize, j: usize| b[at(i, j)] == 255 && b[at(i, j) + 1] == 255;
        let (i, j) = (0..d * d).map(|n| (n % d, n / d)).max_by_key(|&(i, j)| (if bare(i, j) { 1 } else { 2 * ((b[at(i, j)] > 0) as u8 + (b[at(i, j) + 1] > 0) as u8) }, std::cmp::Reverse((j, i)))).unwrap();
        if bare(i, j) { out.extend([255, 255]); continue; }
        // how far this texel's middle is from the block's, in texels
        let off = |n: usize| n as f64 + 0.5 - d as f64 / 2.0;
        for (v, m) in [(b[at(i, j)], off(i) * step[0]), (b[at(i, j) + 1], -off(j) * step[1])] {
            out.push(if v == 0 { 0 } else { (v as f64 + m).round().clamp(1.0, 254.0) as u8 });
        }
    } }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn window_middles_stay_put() {
        let s = (240u32, 180u32, 2u32);
        let one = 2.6 / 127.0;
        // one window: its middle at 10.3 m along and 20.1 m down the map
        let (mx, my, up) = (10.3f64, 20.1f64, 12f64.to_radians().cos());
        let mut b = vec![0u8; super::bytes(s)];
        for y in 78..83usize { for x in 39..44usize {
            b[(y * 240 + x) * 2] = (128.0 + (mx - (x as f64 + 0.5) * 0.25) / one).round() as u8;
            b[(y * 240 + x) * 2 + 1] = (128.0 - (my - (y as f64 + 0.5) * 0.25) / up / one).round() as u8;
        } }
        let c = super::shrink_panes(&b, s, 2);
        let mut n = 0;
        for y in 0..90usize { for x in 0..120usize {
            let (a, u) = (c[(y * 120 + x) * 2], c[(y * 120 + x) * 2 + 1]);
            if a == 0 { continue; }
            n += 1;
            assert!(((x as f64 + 0.5) * 0.5 + (a as f64 - 128.0) * one - mx).abs() < 0.03);
            assert!(((y as f64 + 0.5) * 0.5 - (u as f64 - 128.0) * one * up - my).abs() < 0.03);
        } }
        assert!(n >= 6);
    }
    #[test]
    fn shrink_averages_or_picks() {
        let b: Vec<u8> = vec![0, 10, 20, 30, 2, 12, 22, 33];
        assert_eq!(super::shrink(&b, (4, 2, 1), 2, true), vec![6, 26]);
        assert_eq!(super::shrink(&b, (4, 2, 1), 2, false), vec![0, 20]);
    }
}
