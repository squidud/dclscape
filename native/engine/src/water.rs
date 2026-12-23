//! Live water (the app's WaterEffect), once per frame on the averaged frame. See water.wgsl.

const SHADER: &str = include_str!("water.wgsl");

/// the uniform block, laid out as water.wgsl's WaterU
#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
pub struct WaterU {
    pub tan: [f32; 4],
    pub v2e0: [f32; 4],
    pub v2e1: [f32; 4],
    pub v2e2: [f32; 4],
    pub cam_enu: [f32; 4],
    pub sun_view: [f32; 4],
    pub sun_e: [f32; 4],
    pub wind: [f32; 4],
    pub m2e0: [f32; 4],
    pub m2e1: [f32; 4],
    pub m2e2: [f32; 4],
    pub cam_enu_m: [f32; 4],
    pub map_rect: [f32; 4],
    pub cr0: [f32; 4],
    pub cr1: [f32; 4],
    pub cr2: [f32; 4],
    pub cam_rel: [f32; 4],
    pub sh_view0: [f32; 16],
    pub sh_view1: [f32; 16],
    pub sh: [f32; 4],
    pub sh_far: [f32; 4],
    pub sh_shift: [f32; 4],
    pub glass: [f32; 4],
    pub g2e: [[f32; 4]; 3],
}

pub struct Water {
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    ubuf: wgpu::Buffer,
    sampler: wgpu::Sampler,
    /// the panorama goes round
    around: wgpu::Sampler,
    pub out: wgpu::Texture,
}

impl Water {
    pub fn new(device: &wgpu::Device, w: u32, h: u32, clouds_layout: &wgpu::BindGroupLayout) -> Water {
        // the clouds' shadow map lookups dim the sun glint under clouds (group 1, as in the light pass)
        let src = format!("{SHADER}\n{}\n{}", crate::clouds::COMMON, crate::clouds::GROUND);
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("water"), source: wgpu::ShaderSource::Wgsl(src.into()) });
        let frag = wgpu::ShaderStages::FRAGMENT;
        let tex = |b: u32, filterable: bool| wgpu::BindGroupLayoutEntry { binding: b, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None };
        let depth = |b: u32| wgpu::BindGroupLayoutEntry { binding: b, visibility: frag, ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Depth, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }, count: None };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("water"),
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: frag, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                tex(1, true),
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: frag, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
                tex(3, false),
                tex(4, true),
                depth(5),
                depth(6),
                tex(7, false),
                tex(8, true),
                wgpu::BindGroupLayoutEntry { binding: 9, visibility: frag, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&layout, clouds_layout], push_constant_ranges: &[] });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("water"),
            layout: Some(&pl),
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_full"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some("fs_water"), compilation_options: Default::default(), targets: &[Some(wgpu::TextureFormat::Rgba16Float.into())] }),
            multiview: None,
            cache: None,
        });
        let ubuf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("water"), size: std::mem::size_of::<WaterU>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let around = device.create_sampler(&wgpu::SamplerDescriptor { address_mode_u: wgpu::AddressMode::Repeat, mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let out = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("water out"), size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 }, mip_level_count: 1, sample_count: 1,
            dimension: wgpu::TextureDimension::D2, format: wgpu::TextureFormat::Rgba16Float, usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC, view_formats: &[],
        });
        Water { pipeline, layout, ubuf, sampler, around, out }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn run(&self, device: &wgpu::Device, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, frame: &wgpu::TextureView, vz: &wgpu::TextureView, glass: &wgpu::TextureView, mirror: &wgpu::TextureView, water_map: &wgpu::TextureView, sh0: &wgpu::TextureView, sh1: &wgpu::TextureView, clouds: &wgpu::BindGroup, u: &WaterU) {
        queue.write_buffer(&self.ubuf, 0, bytemuck::bytes_of(u));
        fn tv(b: u32, v: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> { wgpu::BindGroupEntry { binding: b, resource: wgpu::BindingResource::TextureView(v) } }
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: self.ubuf.as_entire_binding() },
                tv(1, frame),
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                tv(3, vz),
                tv(4, water_map),
                tv(5, sh0),
                tv(6, sh1),
                tv(7, glass),
                tv(8, mirror),
                wgpu::BindGroupEntry { binding: 9, resource: wgpu::BindingResource::Sampler(&self.around) },
            ],
        });
        let ov = self.out.create_view(&Default::default());
        let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("water"), color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &ov, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })], depth_stencil_attachment: None, timestamp_writes: None, occlusion_query_set: None });
        rp.set_pipeline(&self.pipeline);
        rp.set_bind_group(0, &bg, &[]);
        rp.set_bind_group(1, clouds, &[]);
        rp.draw(0..3, 0..1);
    }
}
