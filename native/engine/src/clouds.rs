//! Volumetric clouds (takram three-clouds, as the app runs it). The raymarch runs inside the
//! light pass (clouds_light.wgsl, bind group 1); the cloud shadow maps (Beer shadow maps) are
//! computed once per frame here (cloud_shadow.wgsl), averaging several noise slices as the
//! app's temporal resolve does over frames.

use glam::{DMat4, DVec3, DVec4};
use serde::Deserialize;

pub const COMMON: &str = include_str!("clouds_common.wgsl");
pub const LIGHT: &str = include_str!("clouds_light.wgsl");
/// cloud shadow map lookups (the light pass and the water)
pub const GROUND: &str = include_str!("clouds_ground.wgsl");
const SHADOW: &str = include_str!("cloud_shadow.wgsl");

#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
pub struct CloudsU {
    pub alt_corr: [f32; 4],
    pub misc0: [f32; 4],
    pub lw: [f32; 4],
    pub shape_rep: [f32; 4],
    pub shape_off: [f32; 4],
    pub det_rep: [f32; 4],
    pub det_off: [f32; 4],
    pub turb: [f32; 4],
    pub min_layer: [f32; 4],
    pub max_layer: [f32; 4],
    pub min_int: [f32; 4],
    pub max_int: [f32; 4],
    pub density_scales: [f32; 4],
    pub shape_amounts: [f32; 4],
    pub detail_amounts: [f32; 4],
    pub weather_exp: [f32; 4],
    pub shape_bias: [f32; 4],
    pub cov_width: [f32; 4],
    pub heights: [f32; 4],
    pub layer_mask: [f32; 4],
    pub dp_exp: [f32; 4],
    pub dp_exponents: [f32; 4],
    pub dp_lin: [f32; 4],
    pub dp_const: [f32; 4],
    pub march: [f32; 4],
    pub march2: [f32; 4],
    pub sec: [f32; 4],
    pub light: [f32; 4],
    pub shl: [f32; 4],
    pub shf: [f32; 4],
    pub sh_int0: [f32; 4],
    pub sh_int1: [f32; 4],
    pub sh_mat0: [f32; 16],
    pub sh_mat1: [f32; 16],
    pub sh_mat2: [f32; 16],
    pub inv_sh0: [f32; 16],
    pub inv_sh1: [f32; 16],
    pub inv_sh2: [f32; 16],
    pub view: [f32; 16],
    pub sm: [f32; 4],
    pub sm2: [f32; 4],
    pub origin: [f32; 4],
    pub sun: [f32; 4],
}

#[derive(Deserialize, serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DensityProfile {
    pub exp_terms: [f64; 4],
    pub exponents: [f64; 4],
    pub linear_terms: [f64; 4],
    pub constant_terms: [f64; 4],
}

/// the clouds material's uniforms as the app has them for a frame (names as in takram's
/// shaders; the app's world frame is ECEF in the sandbox and tileset frame = ECEF)
#[derive(Deserialize, serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudsJob {
    pub coverage: f64,
    pub scattering_coefficient: f64,
    pub absorption_coefficient: f64,
    pub local_weather_repeat: [f64; 2],
    pub local_weather_offset: [f64; 2],
    pub shape_repeat: [f64; 3],
    pub shape_offset: [f64; 3],
    pub shape_detail_repeat: [f64; 3],
    pub shape_detail_offset: [f64; 3],
    pub turbulence_repeat: [f64; 2],
    pub turbulence_displacement: f64,
    pub min_layer_heights: [f64; 4],
    pub max_layer_heights: [f64; 4],
    pub min_interval_heights: [f64; 3],
    pub max_interval_heights: [f64; 3],
    pub density_scales: [f64; 4],
    pub shape_amounts: [f64; 4],
    pub shape_detail_amounts: [f64; 4],
    pub weather_exponents: [f64; 4],
    pub shape_altering_biases: [f64; 4],
    pub coverage_filter_widths: [f64; 4],
    pub min_height: f64,
    pub max_height: f64,
    pub shadow_top_height: f64,
    pub shadow_bottom_height: f64,
    pub shadow_layer_mask: [f64; 4],
    pub density_profile: DensityProfile,
    pub bottom_radius: f64,
    pub altitude_correction: [f64; 3],
    pub sun_direction: [f64; 3],
    pub camera_height: f64,
    pub camera_near: f64,
    pub camera_far: f64,
    pub mip_level_scale: f64,
    pub sky_light_scale: f64,
    pub ground_bounce_scale: f64,
    pub powder_scale: f64,
    pub powder_exponent: f64,
    pub max_iteration_count: f64,
    pub min_step_size: f64,
    pub max_step_size: f64,
    pub max_ray_distance: f64,
    pub perspective_step_scale: f64,
    pub min_density: f64,
    pub min_extinction: f64,
    pub min_transmittance: f64,
    pub max_iteration_count_to_sun: f64,
    pub max_iteration_count_to_ground: f64,
    pub min_secondary_step_size: f64,
    pub secondary_step_scale: f64,
    pub shadow_intervals: Vec<[f64; 2]>,
    /// world -> clip of each cascade (Matrix4.elements, column-major)
    pub shadow_matrices: Vec<Vec<f64>>,
    pub shadow_far: f64,
    pub max_shadow_filter_radius: f64,
    pub max_shadow_length_iteration_count: f64,
    pub min_shadow_length_step_size: f64,
    pub max_shadow_length_ray_distance: f64,
    pub haze_density_scale: f64,
    pub haze_exponent: f64,
    pub haze_scattering_coefficient: f64,
    pub haze_absorption_coefficient: f64,
    /// the main camera's world -> view
    pub view_matrix: Vec<f64>,
    /// the shadow material: clip -> world of each cascade, and its march settings
    pub inverse_shadow_matrices: Vec<Vec<f64>>,
    pub shadow_max_iteration_count: f64,
    pub shadow_min_step_size: f64,
    pub shadow_max_step_size: f64,
    pub shadow_min_density: f64,
    pub shadow_min_extinction: f64,
    pub shadow_min_transmittance: f64,
    pub optical_depth_tail_scale: f64,
    pub shadow_map_size: u32,
    /// the AP effect's shadowRadius
    pub ap_shadow_radius: f64,
    /// test switch: false leaves out the clouds' shadows on the ground (default true)
    #[serde(default = "yes")]
    pub ground_shadows: bool,
}

fn yes() -> bool { true }

fn m4(v: &[f64]) -> DMat4 { if v.len() == 16 { DMat4::from_cols_slice(v) } else { DMat4::IDENTITY } }
fn f4(a: [f64; 4]) -> [f32; 4] { [a[0] as f32, a[1] as f32, a[2] as f32, a[3] as f32] }
fn f3(a: [f64; 3], w: f64) -> [f32; 4] { [a[0] as f32, a[1] as f32, a[2] as f32, w as f32] }

/// the uniform block for a frame; `origin` the frame origin (ECEF m), `vfov` radians
pub fn uniforms(c: &CloudsJob, origin: DVec3, width: u32, height: u32, vfov: f64) -> CloudsU {
    let t = DMat4::from_translation(origin);
    let ti = DMat4::from_translation(-origin);
    let sh = |k: usize| (m4(c.shadow_matrices.get(k).map(|v| v.as_slice()).unwrap_or(&[])) * t).as_mat4().to_cols_array();
    let ish = |k: usize| (ti * m4(c.inverse_shadow_matrices.get(k).map(|v| v.as_slice()).unwrap_or(&[]))).as_mat4().to_cols_array();
    let iv = |k: usize| c.shadow_intervals.get(k).copied().unwrap_or([0.0, 0.0]);
    // world size of one texel of cascade 0 (for the AP's PCF radius)
    let inv0 = m4(c.inverse_shadow_matrices.first().map(|v| v.as_slice()).unwrap_or(&[]));
    let size = c.shadow_map_size.max(1) as f64;
    let p0 = inv0 * DVec4::new(0.0, 0.0, 0.0, 1.0);
    let p1 = inv0 * DVec4::new(2.0 / size, 0.0, 0.0, 1.0);
    let texel = ((p1.truncate() / p1.w) - (p0.truncate() / p0.w)).length();
    let px_angle = 2.0 * (vfov / 2.0).tan() / height as f64;
    CloudsU {
        alt_corr: f3(c.altitude_correction, c.bottom_radius),
        misc0: [c.coverage as f32, c.scattering_coefficient as f32, c.absorption_coefficient as f32, if c.ground_shadows { 1.0 } else { 2.0 }],
        lw: [c.local_weather_repeat[0] as f32, c.local_weather_repeat[1] as f32, c.local_weather_offset[0] as f32, c.local_weather_offset[1] as f32],
        shape_rep: f3(c.shape_repeat, c.turbulence_displacement),
        shape_off: f3(c.shape_offset, c.mip_level_scale),
        det_rep: f3(c.shape_detail_repeat, c.haze_density_scale),
        det_off: f3(c.shape_detail_offset, c.haze_exponent),
        turb: [c.turbulence_repeat[0] as f32, c.turbulence_repeat[1] as f32, c.haze_scattering_coefficient as f32, c.haze_absorption_coefficient as f32],
        min_layer: f4(c.min_layer_heights),
        max_layer: f4(c.max_layer_heights),
        min_int: f3(c.min_interval_heights, c.min_height),
        max_int: f3(c.max_interval_heights, c.max_height),
        density_scales: f4(c.density_scales),
        shape_amounts: f4(c.shape_amounts),
        detail_amounts: f4(c.shape_detail_amounts),
        weather_exp: f4(c.weather_exponents),
        shape_bias: f4(c.shape_altering_biases),
        cov_width: f4(c.coverage_filter_widths),
        heights: [c.shadow_top_height as f32, c.shadow_bottom_height as f32, c.camera_height as f32, c.camera_near as f32],
        layer_mask: f4(c.shadow_layer_mask),
        dp_exp: f4(c.density_profile.exp_terms),
        dp_exponents: f4(c.density_profile.exponents),
        dp_lin: f4(c.density_profile.linear_terms),
        dp_const: f4(c.density_profile.constant_terms),
        march: [c.max_iteration_count as f32, c.min_step_size as f32, c.max_step_size as f32, c.max_ray_distance as f32],
        march2: [c.perspective_step_scale as f32, c.min_density as f32, c.min_extinction as f32, c.min_transmittance as f32],
        sec: [c.max_iteration_count_to_sun as f32, c.max_iteration_count_to_ground as f32, c.min_secondary_step_size as f32, c.secondary_step_scale as f32],
        light: [c.sky_light_scale as f32, c.ground_bounce_scale as f32, c.powder_scale as f32, c.powder_exponent as f32],
        shl: [c.max_shadow_length_iteration_count as f32, c.min_shadow_length_step_size as f32, c.max_shadow_length_ray_distance as f32, c.shadow_far as f32],
        shf: [c.max_shadow_filter_radius as f32, 1.0 / size as f32, 0.0, c.ap_shadow_radius as f32],
        sh_int0: [iv(0)[0] as f32, iv(0)[1] as f32, iv(1)[0] as f32, iv(1)[1] as f32],
        sh_int1: [iv(2)[0] as f32, iv(2)[1] as f32, texel as f32, px_angle as f32],
        sh_mat0: sh(0),
        sh_mat1: sh(1),
        sh_mat2: sh(2),
        inv_sh0: ish(0),
        inv_sh1: ish(1),
        inv_sh2: ish(2),
        view: (m4(&c.view_matrix) * t).as_mat4().to_cols_array(),
        sm: [c.shadow_max_iteration_count as f32, c.shadow_min_step_size as f32, c.shadow_max_step_size as f32, c.optical_depth_tail_scale as f32],
        sm2: [c.shadow_min_density as f32, c.shadow_min_extinction as f32, c.shadow_min_transmittance as f32, c.camera_far as f32],
        origin: f3([origin.x, origin.y, origin.z], width as f64),
        sun: [height as f32, c.sun_direction[0] as f32, c.sun_direction[1] as f32, c.sun_direction[2] as f32],
    }
}

/// the assets the app's <Clouds> loads (public/assets)
pub struct CloudAssets {
    pub local_weather: image::RgbaImage,
    pub turbulence: image::RgbaImage,
    pub shape: Vec<u8>,
    pub shape_detail: Vec<u8>,
    pub stbn: Vec<u8>,
}

impl CloudAssets {
    pub fn load(dir: &str) -> anyhow::Result<CloudAssets> {
        // "embedded": the copies built into the engine (the installed app has no asset folder)
        let rd = |p: &str| -> anyhow::Result<Vec<u8>> {
            if dir == "embedded" {
                return Ok(match p {
                    "clouds/local_weather.png" => include_bytes!("../../../public/assets/clouds/local_weather.png").to_vec(),
                    "clouds/turbulence.png" => include_bytes!("../../../public/assets/clouds/turbulence.png").to_vec(),
                    "clouds/shape.bin" => include_bytes!("../../../public/assets/clouds/shape.bin").to_vec(),
                    "clouds/shape_detail.bin" => include_bytes!("../../../public/assets/clouds/shape_detail.bin").to_vec(),
                    "core/stbn.bin" => include_bytes!("../../../public/assets/core/stbn.bin").to_vec(),
                    _ => anyhow::bail!("no embedded cloud asset {p}"),
                });
            }
            std::fs::read(format!("{dir}/{p}")).map_err(|e| anyhow::anyhow!("cloud asset {dir}/{p}: {e}"))
        };
        let png = |p: &str| -> anyhow::Result<image::RgbaImage> {
            let mut img = image::load_from_memory(&rd(p)?)?.to_rgba8();
            // Three's TextureLoader uploads these PNGs with UNPACK_FLIP_Y_WEBGL.
            image::imageops::flip_vertical_in_place(&mut img);
            Ok(img)
        };
        let a = CloudAssets {
            local_weather: png("clouds/local_weather.png")?,
            turbulence: png("clouds/turbulence.png")?,
            shape: rd("clouds/shape.bin")?,
            shape_detail: rd("clouds/shape_detail.bin")?,
            stbn: rd("core/stbn.bin")?,
        };
        anyhow::ensure!(a.shape.len() == 128 * 128 * 128 && a.shape_detail.len() == 32 * 32 * 32 && a.stbn.len() == 128 * 128 * 64, "cloud asset sizes");
        Ok(a)
    }
}

pub struct Clouds {
    pub layout_light: wgpu::BindGroupLayout,
    layout_shadow: wgpu::BindGroupLayout,
    layout_out: wgpu::BindGroupLayout,
    pipeline: wgpu::ComputePipeline,
    pub ubuf: wgpu::Buffer,
    sampler: wgpu::Sampler,
    textures: [wgpu::Texture; 5],
    pub bsm: wgpu::Texture,
    pub on: bool,
}

fn tex(device: &wgpu::Device, queue: &wgpu::Queue, dim: wgpu::TextureDimension, size: (u32, u32, u32), format: wgpu::TextureFormat, levels: &[Vec<u8>], bpp: u32) -> wgpu::Texture {
    let t = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("cloud asset"), size: wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: size.2 },
        mip_level_count: levels.len() as u32, sample_count: 1, dimension: dim, format,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST, view_formats: &[],
    });
    for (l, data) in levels.iter().enumerate() {
        let (w, h) = ((size.0 >> l).max(1), (size.1 >> l).max(1));
        let d = if dim == wgpu::TextureDimension::D3 { size.2 } else { 1 };
        queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: &t, mip_level: l as u32, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            data,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(w * bpp), rows_per_image: Some(h) },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: d },
        );
    }
    t
}

/// a full mip chain by 2x2 box averages (gl.generateMipmap)
fn mips(img: &image::RgbaImage) -> Vec<Vec<u8>> {
    let mut out = vec![img.as_raw().clone()];
    let (mut w, mut h) = img.dimensions();
    while w > 1 || h > 1 {
        let (nw, nh) = ((w / 2).max(1), (h / 2).max(1));
        let src = out.last().unwrap();
        let mut dst = vec![0u8; (nw * nh * 4) as usize];
        for y in 0..nh {
            for x in 0..nw {
                for c in 0..4 {
                    let mut s = 0u32;
                    for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                        let (sx, sy) = ((x * 2 + dx).min(w - 1), (y * 2 + dy).min(h - 1));
                        s += src[((sy * w + sx) * 4 + c) as usize] as u32;
                    }
                    dst[((y * nw + x) * 4 + c) as usize] = ((s + 2) / 4) as u8;
                }
            }
        }
        out.push(dst);
        w = nw;
        h = nh;
    }
    out
}

impl Clouds {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Clouds {
        let frag_comp = wgpu::ShaderStages::FRAGMENT | wgpu::ShaderStages::COMPUTE;
        let t = |b: u32, dim: wgpu::TextureViewDimension, filterable: bool| wgpu::BindGroupLayoutEntry { binding: b, visibility: frag_comp, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable }, view_dimension: dim, multisampled: false }, count: None };
        let common = |extra: bool| {
            let mut e = vec![
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: frag_comp, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                t(1, wgpu::TextureViewDimension::D2, true),
                t(2, wgpu::TextureViewDimension::D2, true),
                t(3, wgpu::TextureViewDimension::D3, true),
                t(4, wgpu::TextureViewDimension::D3, true),
                t(5, wgpu::TextureViewDimension::D3, false),
                wgpu::BindGroupLayoutEntry { binding: 6, visibility: frag_comp, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ];
            if extra { e.push(t(7, wgpu::TextureViewDimension::D2Array, false)); }
            e
        };
        let layout_light = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("clouds light"), entries: &common(true) });
        let layout_shadow = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("clouds shadow"), entries: &common(false) });
        let layout_out = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("bsm out"), entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0, visibility: wgpu::ShaderStages::COMPUTE,
            ty: wgpu::BindingType::StorageTexture { access: wgpu::StorageTextureAccess::WriteOnly, format: wgpu::TextureFormat::Rgba32Float, view_dimension: wgpu::TextureViewDimension::D2Array }, count: None,
        }] });
        let src = format!("{COMMON}\n{SHADOW}");
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("cloud shadow"), source: wgpu::ShaderSource::Wgsl(src.into()) });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout_out, &layout_shadow], push_constant_ranges: &[] });
        let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor { label: Some("cloud shadow"), layout: Some(&pl), module: &module, entry_point: Some("cs_bsm"), compilation_options: Default::default(), cache: None });
        let ubuf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("clouds"), size: std::mem::size_of::<CloudsU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        queue.write_buffer(&ubuf, 0, bytemuck::bytes_of(&CloudsU::default()));
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            address_mode_u: wgpu::AddressMode::Repeat, address_mode_v: wgpu::AddressMode::Repeat, address_mode_w: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, mipmap_filter: wgpu::FilterMode::Linear, ..Default::default()
        });
        let d2 = wgpu::TextureDimension::D2;
        let d3 = wgpu::TextureDimension::D3;
        let textures = [
            tex(device, queue, d2, (1, 1, 1), wgpu::TextureFormat::Rgba8Unorm, &[vec![0; 4]], 4),
            tex(device, queue, d2, (1, 1, 1), wgpu::TextureFormat::Rgba8Unorm, &[vec![0; 4]], 4),
            tex(device, queue, d3, (1, 1, 1), wgpu::TextureFormat::R8Unorm, &[vec![0; 1]], 1),
            tex(device, queue, d3, (1, 1, 1), wgpu::TextureFormat::R8Unorm, &[vec![0; 1]], 1),
            tex(device, queue, d3, (1, 1, 1), wgpu::TextureFormat::R8Unorm, &[vec![0; 1]], 1),
        ];
        let bsm = Self::bsm_tex(device, 1);
        Clouds { layout_light, layout_shadow, layout_out, pipeline, ubuf, sampler, textures, bsm, on: false }
    }

    fn bsm_tex(device: &wgpu::Device, size: u32) -> wgpu::Texture {
        device.create_texture(&wgpu::TextureDescriptor {
            label: Some("cloud bsm"), size: wgpu::Extent3d { width: size, height: size, depth_or_array_layers: 3 },
            mip_level_count: 1, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba32Float,
            usage: wgpu::TextureUsages::STORAGE_BINDING | wgpu::TextureUsages::TEXTURE_BINDING, view_formats: &[],
        })
    }

    pub fn set_assets(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, a: &CloudAssets) {
        let d2 = wgpu::TextureDimension::D2;
        let d3 = wgpu::TextureDimension::D3;
        let lw = a.local_weather.dimensions();
        let tb = a.turbulence.dimensions();
        self.textures = [
            tex(device, queue, d2, (lw.0, lw.1, 1), wgpu::TextureFormat::Rgba8Unorm, &mips(&a.local_weather), 4),
            tex(device, queue, d2, (tb.0, tb.1, 1), wgpu::TextureFormat::Rgba8Unorm, &mips(&a.turbulence), 4),
            tex(device, queue, d3, (128, 128, 128), wgpu::TextureFormat::R8Unorm, &[a.shape.clone()], 1),
            tex(device, queue, d3, (32, 32, 32), wgpu::TextureFormat::R8Unorm, &[a.shape_detail.clone()], 1),
            tex(device, queue, d3, (128, 128, 64), wgpu::TextureFormat::R8Unorm, &[a.stbn.clone()], 1),
        ];
    }

    fn entries<'a>(&'a self, views: &'a [wgpu::TextureView; 5]) -> Vec<wgpu::BindGroupEntry<'a>> {
        vec![
            wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&views[0]) },
            wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(&views[1]) },
            wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(&views[2]) },
            wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(&views[3]) },
            wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::TextureView(&views[4]) },
            wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::Sampler(&self.sampler) },
        ]
    }

    fn views(&self) -> [wgpu::TextureView; 5] {
        std::array::from_fn(|i| self.textures[i].create_view(&Default::default()))
    }

    /// the light pass's group 1
    pub fn light_bind(&self, device: &wgpu::Device) -> wgpu::BindGroup {
        let views = self.views();
        let bv = self.bsm.create_view(&wgpu::TextureViewDescriptor { dimension: Some(wgpu::TextureViewDimension::D2Array), ..Default::default() });
        let mut e = self.entries(&views);
        e.push(wgpu::BindGroupEntry { binding: 7, resource: wgpu::BindingResource::TextureView(&bv) });
        device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("clouds light"), layout: &self.layout_light, entries: &e })
    }

    /// set this frame's clouds (None: off) and build its cloud shadow maps, averaging `slices`
    /// noise slices
    pub fn frame(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, u: Option<(&CloudsU, u32)>, slices: u32) {
        let Some((u, size)) = u else {
            self.on = false;
            queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&CloudsU::default()));
            return;
        };
        self.on = true;
        if self.bsm.width() != size {
            self.bsm = Self::bsm_tex(device, size);
        }
        // one dispatch per slice into a scratch map, averaged: done in-shader would need a
        // read-write storage texture; instead march `slices` times inside each invocation
        let mut uu = *u;
        uu.shf[2] = slices as f32;
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&uu));
        let views = self.views();
        let g1 = device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.layout_shadow, entries: &self.entries(&views) });
        let ov = self.bsm.create_view(&wgpu::TextureViewDescriptor { dimension: Some(wgpu::TextureViewDimension::D2Array), ..Default::default() });
        let g0 = device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.layout_out, entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&ov) }] });
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let mut cp = enc.begin_compute_pass(&Default::default());
            cp.set_pipeline(&self.pipeline);
            cp.set_bind_group(0, &g0, &[]);
            cp.set_bind_group(1, &g1, &[]);
            cp.dispatch_workgroups(size.div_ceil(8), size.div_ceil(8), 3);
        }
        queue.submit([enc.finish()]);
        // the light pass reads the STBN slice from the atmosphere uniforms
        uu.shf[2] = 0.0;
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(&uu));
    }
}
