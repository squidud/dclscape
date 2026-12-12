//! Lens glare: the app's GlarePass (src/render/GlarePass.ts), ported to wgpu.
//! Its lens-specific textures (diffraction PSF, dirt, still droplets) are made
//! by the app (lib/optics.ts) and handed over with the job.

use bytemuck::{Pod, Zeroable};

const SHADER: &str = include_str!("glare.wgsl");
const MAX_GHOSTS: usize = 12;

/// one frame's GlareParams, as the app set them (plus the PSF it used)
#[derive(Clone, Default)]
pub struct GlareFrame {
    pub enabled: bool,
    pub exposure: f64,
    /// index into the job's PSF list, None = no diffraction sprites
    pub psf: Option<usize>,
    pub psf_density: f64,
    pub glare: f64,
    pub sprite_full: f64,
    pub squeeze: f64,
    pub ghost_count: f64,
    pub ghost_gain: f64,
    pub ghost_tints: Vec<[f64; 3]>,
    pub blades: f64,
    pub blade_curve: f64,
    pub streak: f64,
    pub streak_length: f64,
    pub streak_color: [f64; 3],
    pub halo: f64,
    pub dirt: bool,
    pub dirt_amount: f64,
    pub drops: bool,
    pub rain_drops: bool,
    pub drop_time: f64,
    pub drop_density: f64,
    pub dirt_blur: f64,
    pub sun_uv: [f64; 2],
    pub sun_amt: f64,
    pub sun_tint: [f64; 3],
    pub veil: f64,
    pub veil_tint: [f64; 3],
    pub sun_veil: f64,
    pub sun_ghost: [f64; 3],
    pub dispersion: f64,
    pub sun_radius: f64,
    /// sun transmittance through the clouds (1 = clear)
    pub sun_vis: f64,
}

/// textures the app made for this lens
pub struct GlareAssets {
    /// RGBA half floats, rows bottom-up as the app stores them, square
    pub psfs: Vec<(Vec<u16>, u32)>,
    /// RGBA8 sRGB, rows top-down (canvas)
    pub dirt: Option<(Vec<u8>, u32, u32)>,
    /// RGBA8 linear, rows bottom-up (the app's DataTexture)
    pub drops: Option<(Vec<u8>, u32, u32)>,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct GlareU {
    g: [[f32; 4]; 15],
    ghost_pos: [[f32; 4]; 3],
    ghost_size: [[f32; 4]; 3],
    ghost_tint: [[f32; 4]; 12],
}

struct Tex {
    tex: wgpu::Texture,
    view: wgpu::TextureView,
    mips: u32,
}

pub struct Glare {
    w: u32,
    h: u32,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    smp: wgpu::Sampler,
    p_down: wgpu::RenderPipeline,
    p_mip16: wgpu::RenderPipeline,
    p_mip8: wgpu::RenderPipeline,
    p_mip8s: wgpu::RenderPipeline,
    p_psf: wgpu::RenderPipeline,
    p_ghost: wgpu::RenderPipeline,
    p_sun_ghost: wgpu::RenderPipeline,
    p_streak: wgpu::RenderPipeline,
    p_rain: wgpu::RenderPipeline,
    p_comp: wgpu::RenderPipeline,
    pyramid: Tex,
    glare_t: Tex,
    rain: Tex,
    psfs: Vec<Tex>,
    dirt: Option<Tex>,
    drops: Option<Tex>,
    dummy: Tex,
    pub out: wgpu::Texture,
    out_view: wgpu::TextureView,
    ghost_pos: [f64; MAX_GHOSTS],
    ghost_size: [f64; MAX_GHOSTS],
}

fn fract(x: f64) -> f64 {
    x - x.floor()
}

fn mip_count(w: u32, h: u32) -> u32 {
    32 - w.max(h).max(1).leading_zeros()
}

impl Glare {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue, w: u32, h: u32, assets: &GlareAssets) -> Glare {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("glare"), source: wgpu::ShaderSource::Wgsl(SHADER.into()) });
        let vis = wgpu::ShaderStages::FRAGMENT | wgpu::ShaderStages::VERTEX;
        let tex_entry = |binding: u32| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: vis,
            ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
            count: None,
        };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("glare"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: vis, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: vis, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
                tex_entry(2),
                tex_entry(3),
                tex_entry(4),
                tex_entry(5),
                tex_entry(6),
                tex_entry(7),
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout], push_constant_ranges: &[] });
        let f16 = wgpu::TextureFormat::Rgba16Float;
        let add = wgpu::BlendState {
            color: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
            alpha: wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add },
        };
        let mk = |vs: &str, fs: &str, format: wgpu::TextureFormat, blend: Option<wgpu::BlendState>| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(fs),
                layout: Some(&pl),
                vertex: wgpu::VertexState { module: &module, entry_point: Some(vs), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(fs), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format, blend, write_mask: wgpu::ColorWrites::ALL })] }),
                multiview: None,
                cache: None,
            })
        };
        let mktex = |tw: u32, th: u32, format: wgpu::TextureFormat, mips: u32| {
            let tex = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("glare"),
                size: wgpu::Extent3d { width: tw.max(1), height: th.max(1), depth_or_array_layers: 1 },
                mip_level_count: mips,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            });
            let view = tex.create_view(&Default::default());
            Tex { tex, view, mips }
        };
        // the app rounds (not ceil) these sizes
        let (pw, ph) = (((w as f64) / 4.0).round().max(1.0) as u32, ((h as f64) / 4.0).round().max(1.0) as u32);
        let (gw, gh) = (((w as f64) / 2.0).round().max(1.0) as u32, ((h as f64) / 2.0).round().max(1.0) as u32);
        let upload = |t: &Tex, data: &[u8], bpp: u32, tw: u32, th: u32| {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo { texture: &t.tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
                data,
                wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(tw * bpp), rows_per_image: Some(th) },
                wgpu::Extent3d { width: tw, height: th, depth_or_array_layers: 1 },
            );
        };
        // stored top row first: the app's bottom-up DataTextures are flipped here
        let flip_rows = |data: &[u8], row: usize| -> Vec<u8> { data.chunks(row).rev().flatten().copied().collect() };
        let psfs = assets
            .psfs
            .iter()
            .map(|(d, n)| {
                let t = mktex(*n, *n, f16, 1);
                upload(&t, &flip_rows(bytemuck::cast_slice(d), *n as usize * 8), 8, *n, *n);
                t
            })
            .collect();
        let dirt = assets.dirt.as_ref().map(|(d, dw, dh)| {
            let t = mktex(*dw, *dh, wgpu::TextureFormat::Rgba8UnormSrgb, mip_count(*dw, *dh));
            upload(&t, d, 4, *dw, *dh);
            t
        });
        let drops = assets.drops.as_ref().map(|(d, dw, dh)| {
            let t = mktex(*dw, *dh, wgpu::TextureFormat::Rgba8Unorm, mip_count(*dw, *dh));
            upload(&t, &flip_rows(d, *dw as usize * 4), 4, *dw, *dh);
            t
        });
        let out = mktex(w, h, f16, 1);
        let mut ghost_pos = [0.0; MAX_GHOSTS];
        let mut ghost_size = [0.0; MAX_GHOSTS];
        for i in 0..MAX_GHOSTS {
            let fi = i as f64;
            let h1 = fract((fi * 12.9898 + 4.1).sin() * 43758.5453);
            let h2 = fract((fi * 78.233 + 1.7).sin() * 43758.5453);
            ghost_pos[i] = if i % 3 == 0 { -(0.2 + h1 * 1.3) } else if i % 3 == 1 { -(1.0 + h1 * 0.9) } else { 0.3 + h1 * 0.9 };
            ghost_size[i] = 0.015 + h2.powf(1.6) * 0.16;
        }
        let g = Glare {
            w,
            h,
            ubuf: device.create_buffer(&wgpu::BufferDescriptor { label: Some("glare"), size: std::mem::size_of::<GlareU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }),
            smp: device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, mipmap_filter: wgpu::FilterMode::Linear, ..Default::default() }),
            p_down: mk("vs_full", "fs_down", f16, None),
            p_mip16: mk("vs_full", "fs_mip", f16, None),
            p_mip8: mk("vs_full", "fs_mip", wgpu::TextureFormat::Rgba8Unorm, None),
            p_mip8s: mk("vs_full", "fs_mip", wgpu::TextureFormat::Rgba8UnormSrgb, None),
            p_psf: mk("vs_psf", "fs_psf", f16, Some(add)),
            p_ghost: mk("vs_ghost", "fs_ghost", f16, Some(add)),
            p_sun_ghost: mk("vs_sun_ghost", "fs_ghost", f16, Some(add)),
            p_streak: mk("vs_streak", "fs_streak", f16, Some(add)),
            p_rain: mk("vs_full", "fs_raindrops", wgpu::TextureFormat::Rgba8Unorm, None),
            p_comp: mk("vs_full", "fs_composite", f16, None),
            pyramid: mktex(pw, ph, f16, mip_count(pw, ph)),
            glare_t: mktex(gw, gh, f16, 1),
            rain: mktex(1536, 864, wgpu::TextureFormat::Rgba8Unorm, mip_count(1536, 864)),
            psfs,
            dirt,
            drops,
            dummy: mktex(1, 1, f16, 1),
            out_view: out.view,
            out: out.tex,
            layout,
            ghost_pos,
            ghost_size,
        };
        // static textures' mip chains
        let mut enc = device.create_command_encoder(&Default::default());
        if let Some(t) = &g.dirt {
            g.mips(device, &mut enc, t, &g.p_mip8s);
        }
        if let Some(t) = &g.drops {
            g.mips(device, &mut enc, t, &g.p_mip8);
        }
        queue.submit([enc.finish()]);
        g
    }

    fn bind(&self, device: &wgpu::Device, v: [&wgpu::TextureView; 6]) -> wgpu::BindGroup {
        let mut entries = vec![
            wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.smp) },
        ];
        for (i, view) in v.iter().enumerate() {
            entries.push(wgpu::BindGroupEntry { binding: 2 + i as u32, resource: wgpu::BindingResource::TextureView(view) });
        }
        device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.layout, entries: &entries })
    }

    fn pass(enc: &mut wgpu::CommandEncoder, target: &wgpu::TextureView, pipe: &wgpu::RenderPipeline, bg: &wgpu::BindGroup, clear: bool, verts: u32, inst: u32) {
        let load = if clear { wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT) } else { wgpu::LoadOp::Load };
        let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: target, resolve_target: None, ops: wgpu::Operations { load, store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        rp.set_pipeline(pipe);
        rp.set_bind_group(0, bg, &[]);
        rp.draw(0..verts, 0..inst);
    }

    /// box-filter mip chain below level 0 (as GL's generateMipmap)
    fn mips(&self, device: &wgpu::Device, enc: &mut wgpu::CommandEncoder, t: &Tex, pipe: &wgpu::RenderPipeline) {
        let d = &self.dummy.view;
        for l in 1..t.mips {
            let src = t.tex.create_view(&wgpu::TextureViewDescriptor { base_mip_level: l - 1, mip_level_count: Some(1), ..Default::default() });
            let dst = t.tex.create_view(&wgpu::TextureViewDescriptor { base_mip_level: l, mip_level_count: Some(1), ..Default::default() });
            let bg = self.bind(device, [&src, d, d, d, d, d]);
            Self::pass(enc, &dst, pipe, &bg, true, 3, 1);
        }
    }

    /// glare over `input` (colour / alpha); result in `self.out` (alpha 1)
    pub fn run(&self, device: &wgpu::Device, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, input: &wgpu::TextureView, p: &GlareFrame) {
        let (w, h) = (self.w as f64, self.h as f64);
        let pyr = self.pyramid.tex.size();
        let (pw, ph) = (pyr.width as f64, pyr.height as f64);
        let gsz = self.glare_t.tex.size();
        let (gw, gh) = (gsz.width as f64, gsz.height as f64);
        let (l1w, l1h) = ((pyr.width >> 1).max(1) as f64, (pyr.height >> 1).max(1) as f64);
        let (l2w, l2h) = ((pyr.width >> 2).max(1) as f64, (pyr.height >> 2).max(1) as f64);
        let exposure = p.exposure.max(1e-9);
        let psf = p.psf.and_then(|i| self.psfs.get(i));
        let psf_size = psf.map(|t| t.tex.size().width as f64).unwrap_or(256.0);
        let src_cell_px = (gw / l1w) * (gh / l1h);
        let sprite_px = p.sprite_full * gh;
        let tex_per_px = (psf_size / sprite_px).powi(2);
        let psf_gain = if psf.is_some() { p.glare * p.psf_density * src_cell_px * tex_per_px / p.squeeze.max(1.0) } else { 0.0 };
        let psf_threshold = (0.004 / psf_gain.max(1e-9)).max(1.2);
        let on = p.enabled;
        let sun_cell_r = p.sun_radius + 16.0 / h.max(1.0);
        let f = |x: f64| x as f32;
        let mut ghost_tint = [[0f32; 4]; 12];
        for (i, t) in p.ghost_tints.iter().take(12).enumerate() {
            ghost_tint[i] = [f(t[0]), f(t[1]), f(t[2]), 0.0];
        }
        let q4 = |a: &[f64; MAX_GHOSTS]| [[f(a[0]), f(a[1]), f(a[2]), f(a[3])], [f(a[4]), f(a[5]), f(a[6]), f(a[7])], [f(a[8]), f(a[9]), f(a[10]), f(a[11])]];
        let has_drops = on && (p.drops && self.drops.is_some() || p.rain_drops) && p.dirt_amount > 0.0;
        let uni = GlareU {
            g: [
                [f(exposure), f(1.0 / exposure), f(gw / gh.max(1.0)), 25.0],
                [f(p.sun_uv[0]), f(p.sun_uv[1]), f(sun_cell_r), f(psf_threshold)],
                [f(psf_gain), f(p.sprite_full), f(p.squeeze), f(p.ghost_count)],
                [f(p.ghost_gain), f(p.blades), f(p.blade_curve), 0.3],
                [f(p.dispersion), f(p.streak_length), f(p.streak), if on { f(p.halo) } else { 0.0 }],
                [f(p.streak_color[0]), f(p.streak_color[1]), f(p.streak_color[2]), f(p.dirt_amount)],
                [f(p.sun_uv[0]), f(p.sun_uv[1]), f(p.sun_amt), if on { f(p.veil) } else { 0.0 }],
                [f(p.sun_tint[0]), f(p.sun_tint[1]), f(p.sun_tint[2]), if on { f(p.sun_veil) } else { 0.0 }],
                [f(p.veil_tint[0]), f(p.veil_tint[1]), f(p.veil_tint[2]), f(p.dirt_blur)],
                [f(p.sun_ghost[0]), f(p.sun_ghost[1]), f(p.sun_ghost[2]), if on && p.dirt && self.dirt.is_some() && p.dirt_amount > 0.0 { 1.0 } else { 0.0 }],
                [f(p.dirt_blur * 0.3), f(p.dirt_amount.min(1.0)), if has_drops { 1.0 } else { 0.0 }, 0.16],
                [f(pw), f(ph), f(l1w), f(l1h)],
                [f(l2w), f(l2h), f(gw), f(gh)],
                [f(w), f(h), f(p.sun_vis), f(p.drop_time)],
                [f(p.drop_density), f(gw / gh.max(1.0)), f(1.0 / w), f(1.0 / h)],
            ],
            ghost_pos: q4(&self.ghost_pos),
            ghost_size: q4(&self.ghost_size),
            ghost_tint,
        };
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&uni));
        let d = &self.dummy.view;
        // 1. pyramid
        let lvl0 = self.pyramid.tex.create_view(&wgpu::TextureViewDescriptor { base_mip_level: 0, mip_level_count: Some(1), ..Default::default() });
        let bg = self.bind(device, [input, d, d, d, d, d]);
        Self::pass(enc, &lvl0, &self.p_down, &bg, true, 3, 1);
        self.mips(device, enc, &self.pyramid, &self.p_mip16);
        // 2. sprites
        let psf_view = psf.map(|t| &t.view).unwrap_or(d);
        let bg = self.bind(device, [d, &self.pyramid.view, d, psf_view, d, d]);
        Self::pass(enc, &self.glare_t.view, &self.p_psf, &bg, true, 6, 0);
        if on {
            if psf.is_some() && p.glare > 0.0 {
                Self::pass(enc, &self.glare_t.view, &self.p_psf, &bg, false, 6, (l1w * l1h) as u32);
            }
            let ghosts = p.ghost_count > 0.0 && p.ghost_gain > 0.0;
            if ghosts {
                Self::pass(enc, &self.glare_t.view, &self.p_ghost, &bg, false, 6, (l2w * l2h) as u32 * MAX_GHOSTS as u32);
                if p.sun_ghost.iter().sum::<f64>() > 0.0 {
                    Self::pass(enc, &self.glare_t.view, &self.p_sun_ghost, &bg, false, 6, MAX_GHOSTS as u32);
                }
            }
            if p.streak > 0.0 {
                Self::pass(enc, &self.glare_t.view, &self.p_streak, &bg, false, 6, (l2w * l2h) as u32);
            }
        }
        // 3. raindrops
        if on && p.rain_drops && p.dirt_amount > 0.0 {
            let lvl = self.rain.tex.create_view(&wgpu::TextureViewDescriptor { base_mip_level: 0, mip_level_count: Some(1), ..Default::default() });
            let bg = self.bind(device, [d, d, d, d, d, d]);
            Self::pass(enc, &lvl, &self.p_rain, &bg, true, 3, 1);
            self.mips(device, enc, &self.rain, &self.p_mip8);
        }
        // 4. composite
        let drops = if p.rain_drops { &self.rain.view } else { self.drops.as_ref().map(|t| &t.view).unwrap_or(d) };
        let dirt = self.dirt.as_ref().map(|t| &t.view).unwrap_or(d);
        let bg = self.bind(device, [input, &self.pyramid.view, &self.glare_t.view, d, dirt, drops]);
        Self::pass(enc, &self.out_view, &self.p_comp, &bg, true, 3, 1);
    }
}
