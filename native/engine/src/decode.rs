//! A tile's GLB to what the GPU needs: positions relative to the tile's
//! centre (f64 in the tileset frame), normals, uvs, indices, and its images
//! (kept encoded in the RAM store; decoded on upload).

use draco_core::{DecoderBuffer, Mesh, MeshDecoder};
use glam::{DMat4, DQuat, DVec3};
use serde_json::Value;

pub struct Prim {
    /// interleaved: pos f32x3, normal snorm8x4, uv f32x2 (24 bytes)
    pub vertices: Vec<u8>,
    pub indices: Vec<u32>,
    pub image: Option<usize>,
    pub wrap: [u32; 2],
}

pub struct Image {
    pub bytes: Vec<u8>,
    pub w: u32,
    pub h: u32,
    /// world metres per texel where the mapping is densest (2nd percentile of triangles)
    pub texel_m: f64,
}

/// one image's mip chain from `base` (level number in the full chain) down to 1x1
pub struct MipChain {
    pub base: u32,
    pub w: u32,
    pub h: u32,
    pub levels: Vec<Vec<u8>>,
}

pub fn mip_count(w: u32, h: u32) -> u32 {
    32 - w.max(h).max(1).leading_zeros()
}

/// next level down: 2x2 box average (edge texels repeated on odd sizes)
fn half(src: &[u8], w: u32, h: u32) -> (Vec<u8>, u32, u32) {
    let (nw, nh) = ((w / 2).max(1), (h / 2).max(1));
    let mut out = vec![0u8; (nw * nh * 4) as usize];
    for y in 0..nh {
        let (y0, y1) = ((y * 2).min(h - 1), (y * 2 + 1).min(h - 1));
        for x in 0..nw {
            let (x0, x1) = ((x * 2).min(w - 1), (x * 2 + 1).min(w - 1));
            for c in 0..4 {
                let g = |xx: u32, yy: u32| src[((yy * w + xx) * 4 + c) as usize] as u32;
                out[((y * nw + x) * 4 + c) as usize] = ((g(x0, y0) + g(x1, y0) + g(x0, y1) + g(x1, y1) + 2) / 4) as u8;
            }
        }
    }
    (out, nw, nh)
}

/// decode an image and build its mip chain from level `base` (same texels the full chain has there)
pub fn build_chain(bytes: &[u8], base: u32) -> Option<MipChain> {
    let (mut w, mut h, mut px) = decode_image(bytes)?;
    let n = mip_count(w, h);
    let base = base.min(n - 1);
    for _ in 0..base {
        let (p, nw, nh) = half(&px, w, h);
        px = p;
        w = nw;
        h = nh;
    }
    let (bw, bh) = (w, h);
    let mut levels = vec![px];
    for _ in base + 1..n {
        let (p, nw, nh) = half(levels.last().unwrap(), w, h);
        levels.push(p);
        w = nw;
        h = nh;
    }
    Some(MipChain { base, w: bw, h: bh, levels })
}

impl MipChain {
    pub fn bytes(&self) -> usize {
        self.levels.iter().map(|l| l.len()).sum()
    }
}

pub struct Decoded {
    pub center: DVec3,
    pub prims: Vec<Prim>,
    pub images: Vec<Image>,
    /// bytes this tile holds in the RAM store
    pub ram_bytes: usize,
    /// bytes it takes on the GPU (RGBA8 textures + buffers)
    pub gpu_bytes: usize,
}

pub const VERTEX_SIZE: usize = 24;

/// glTF is y-up; 3D Tiles is z-up (3d-tiles-renderer rotates the same way)
fn y_up_to_z_up() -> DMat4 {
    DMat4::from_cols_array(&[1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0])
}

fn node_matrix(n: &Value) -> DMat4 {
    if let Some(m) = n.get("matrix").and_then(|v| v.as_array()) {
        let a: Vec<f64> = m.iter().map(|v| v.as_f64().unwrap_or(0.0)).collect();
        if a.len() == 16 {
            return DMat4::from_cols_slice(&a);
        }
    }
    let v3 = |k: &str, d: [f64; 3]| -> DVec3 {
        n.get(k).and_then(|v| v.as_array()).map(|a| DVec3::new(a[0].as_f64().unwrap_or(d[0]), a[1].as_f64().unwrap_or(d[1]), a[2].as_f64().unwrap_or(d[2]))).unwrap_or(DVec3::from(d))
    };
    let t = v3("translation", [0.0; 3]);
    let s = v3("scale", [1.0; 3]);
    let r = n.get("rotation").and_then(|v| v.as_array()).map(|a| DQuat::from_xyzw(a[0].as_f64().unwrap_or(0.0), a[1].as_f64().unwrap_or(0.0), a[2].as_f64().unwrap_or(0.0), a[3].as_f64().unwrap_or(1.0))).unwrap_or(DQuat::IDENTITY);
    DMat4::from_scale_rotation_translation(s, r, t)
}

struct Glb<'a> {
    json: Value,
    bin: &'a [u8],
}

fn parse_glb(b: &[u8]) -> anyhow::Result<Glb<'_>> {
    anyhow::ensure!(b.len() >= 20 && &b[0..4] == b"glTF", "not a GLB");
    let rd = |o: usize| u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]) as usize;
    let len0 = rd(12);
    let json: Value = serde_json::from_slice(&b[20..20 + len0])?;
    let o1 = 20 + len0;
    let bin = if b.len() >= o1 + 8 { let l = rd(o1); &b[o1 + 8..(o1 + 8 + l).min(b.len())] } else { &b[0..0] };
    Ok(Glb { json, bin })
}

fn buffer_view<'a>(g: &'a Glb, i: usize) -> &'a [u8] {
    let bv = &g.json["bufferViews"][i];
    let off = bv["byteOffset"].as_u64().unwrap_or(0) as usize;
    let len = bv["byteLength"].as_u64().unwrap_or(0) as usize;
    &g.bin[off.min(g.bin.len())..(off + len).min(g.bin.len())]
}

/// a plain (non-Draco) accessor as f32s / u32s
fn accessor_f32(g: &Glb, i: usize) -> (Vec<f32>, usize) {
    let a = &g.json["accessors"][i];
    let count = a["count"].as_u64().unwrap_or(0) as usize;
    let comps = match a["type"].as_str().unwrap_or("SCALAR") { "VEC2" => 2, "VEC3" => 3, "VEC4" => 4, _ => 1 };
    let ct = a["componentType"].as_u64().unwrap_or(5126);
    let norm = a["normalized"].as_bool().unwrap_or(false);
    let Some(bvi) = a["bufferView"].as_u64() else { return (vec![0.0; count * comps], comps) };
    let bv = &g.json["bufferViews"][bvi as usize];
    let data = buffer_view(g, bvi as usize);
    let off = a["byteOffset"].as_u64().unwrap_or(0) as usize;
    let csize = match ct { 5120 | 5121 => 1, 5122 | 5123 => 2, _ => 4 };
    let stride = bv["byteStride"].as_u64().map(|s| s as usize).unwrap_or(csize * comps);
    let mut out = Vec::with_capacity(count * comps);
    for v in 0..count {
        for c in 0..comps {
            let o = off + v * stride + c * csize;
            let Some(s) = data.get(o..o + csize) else { out.push(0.0); continue };
            let x = match ct {
                5126 => f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
                5121 => { let x = s[0] as f32; if norm { x / 255.0 } else { x } }
                5120 => { let x = s[0] as i8 as f32; if norm { (x / 127.0).max(-1.0) } else { x } }
                5123 => { let x = u16::from_le_bytes([s[0], s[1]]) as f32; if norm { x / 65535.0 } else { x } }
                5122 => { let x = i16::from_le_bytes([s[0], s[1]]) as f32; if norm { (x / 32767.0).max(-1.0) } else { x } }
                5125 => u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f32,
                _ => 0.0,
            };
            out.push(x);
        }
    }
    (out, comps)
}

fn accessor_u32(g: &Glb, i: usize) -> Vec<u32> {
    let a = &g.json["accessors"][i];
    let count = a["count"].as_u64().unwrap_or(0) as usize;
    let ct = a["componentType"].as_u64().unwrap_or(5125);
    let Some(bvi) = a["bufferView"].as_u64() else { return Vec::new() };
    let data = buffer_view(g, bvi as usize);
    let off = a["byteOffset"].as_u64().unwrap_or(0) as usize;
    let mut out = Vec::with_capacity(count);
    for v in 0..count {
        let x = match ct {
            5121 => data.get(off + v).map(|b| *b as u32),
            5123 => data.get(off + v * 2..off + v * 2 + 2).map(|s| u16::from_le_bytes([s[0], s[1]]) as u32),
            _ => data.get(off + v * 4..off + v * 4 + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]])),
        };
        out.push(x.unwrap_or(0));
    }
    out
}

fn draco_attr(mesh: &Mesh, unique_id: u64, comps: usize) -> Option<Vec<f32>> {
    let id = mesh.attribute_id_by_unique_id(unique_id as u32);
    if id < 0 {
        return None;
    }
    Some(mesh.attribute(id).read_f32s(mesh.num_points(), comps))
}

const GL_WRAP: [(u64, u32); 3] = [(33071, 0), (33648, 2), (10497, 1)]; // clamp, mirror, repeat

/// `xf`: the tile's transform (tileset frame)
pub fn decode_glb(bytes: &[u8], xf: &DMat4) -> anyhow::Result<Decoded> {
    let g = parse_glb(bytes)?;
    let j = &g.json;
    // positions per primitive in the tileset frame (f64), gathered first to find the centre
    struct Raw { pos: Vec<DVec3>, uv: Vec<f32>, idx: Vec<u32>, image: Option<usize>, wrap: [u32; 2] }
    let mut m_per_uv: Vec<(Option<usize>, f64)> = Vec::new();
    let mut raws: Vec<Raw> = Vec::new();
    let base = *xf * y_up_to_z_up();
    let scene = j["scene"].as_u64().unwrap_or(0) as usize;
    let mut stack: Vec<(usize, DMat4)> = j["scenes"][scene]["nodes"].as_array().map(|a| a.iter().filter_map(|v| v.as_u64()).map(|n| (n as usize, base)).collect()).unwrap_or_default();
    while let Some((ni, parent)) = stack.pop() {
        let n = &j["nodes"][ni];
        let m = parent * node_matrix(n);
        if let Some(ch) = n["children"].as_array() {
            for c in ch.iter().filter_map(|v| v.as_u64()) {
                stack.push((c as usize, m));
            }
        }
        let Some(mi) = n["mesh"].as_u64() else { continue };
        for p in j["meshes"][mi as usize]["primitives"].as_array().into_iter().flatten() {
            let (pos, uv, idx) = if let Some(dr) = p.get("extensions").and_then(|e| e.get("KHR_draco_mesh_compression")) {
                let data = buffer_view(&g, dr["bufferView"].as_u64().unwrap_or(0) as usize);
                let mut buf = DecoderBuffer::new(data);
                let mut mesh = Mesh::new();
                MeshDecoder::new().decode(&mut buf, &mut mesh).map_err(|e| anyhow::anyhow!("draco: {e:?}"))?;
                let at = &dr["attributes"];
                let pos = at["POSITION"].as_u64().and_then(|u| draco_attr(&mesh, u, 3)).unwrap_or_default();
                let uv = at["TEXCOORD_0"].as_u64().and_then(|u| draco_attr(&mesh, u, 2)).unwrap_or_default();
                let mut idx = Vec::with_capacity(mesh.num_faces() * 3);
                for f in mesh.faces() {
                    idx.extend_from_slice(&[f[0].0, f[1].0, f[2].0]);
                }
                (pos, uv, idx)
            } else {
                let at = &p["attributes"];
                let Some(pi) = at["POSITION"].as_u64() else { continue };
                let pos = accessor_f32(&g, pi as usize).0;
                let uv = at["TEXCOORD_0"].as_u64().map(|u| accessor_f32(&g, u as usize).0).unwrap_or_default();
                let idx = match p["indices"].as_u64() { Some(ii) => accessor_u32(&g, ii as usize), None => (0..(pos.len() / 3) as u32).collect() };
                (pos, uv, idx)
            };
            let pts: Vec<DVec3> = pos.chunks_exact(3).map(|c| m.transform_point3(DVec3::new(c[0] as f64, c[1] as f64, c[2] as f64))).collect();
            let (mut image, mut wrap) = (None, [1u32, 1u32]);
            if let Some(mat) = p["material"].as_u64() {
                if let Some(ti) = j["materials"][mat as usize]["pbrMetallicRoughness"]["baseColorTexture"]["index"].as_u64() {
                    let t = &j["textures"][ti as usize];
                    image = t["source"].as_u64().map(|s| s as usize);
                    if let Some(si) = t["sampler"].as_u64() {
                        let s = &j["samplers"][si as usize];
                        let w = |k: &str| GL_WRAP.iter().find(|(gl, _)| Some(*gl) == s[k].as_u64()).map(|x| x.1).unwrap_or(1);
                        wrap = [w("wrapS"), w("wrapT")];
                    }
                }
            }
            raws.push(Raw { pos: pts, uv, idx, image, wrap });
        }
    }
    // centre: middle of the bounds
    let (mut lo, mut hi) = (DVec3::splat(f64::INFINITY), DVec3::splat(f64::NEG_INFINITY));
    for r in &raws {
        for p in &r.pos {
            lo = lo.min(*p);
            hi = hi.max(*p);
        }
    }
    let center = if lo.x.is_finite() { (lo + hi) * 0.5 } else { xf.transform_point3(DVec3::ZERO) };
    let mut prims = Vec::with_capacity(raws.len());
    let mut ram = 0usize;
    for r in raws {
        let nv = r.pos.len();
        // area-weighted vertex normals
        let mut nrm = vec![DVec3::ZERO; nv];
        for t in r.idx.chunks_exact(3) {
            let (a, b, c) = (t[0] as usize, t[1] as usize, t[2] as usize);
            if a >= nv || b >= nv || c >= nv {
                continue;
            }
            let n = (r.pos[b] - r.pos[a]).cross(r.pos[c] - r.pos[a]);
            nrm[a] += n;
            nrm[b] += n;
            nrm[c] += n;
        }
        // world metres per uv unit, densest end (2nd percentile over triangles)
        if r.image.is_some() && r.uv.len() >= nv * 2 {
            let mut d: Vec<f64> = Vec::with_capacity(r.idx.len() / 3);
            for t in r.idx.chunks_exact(3) {
                let (a, b, c) = (t[0] as usize, t[1] as usize, t[2] as usize);
                if a >= nv || b >= nv || c >= nv { continue; }
                let wa = (r.pos[b] - r.pos[a]).cross(r.pos[c] - r.pos[a]).length();
                let (ua, va) = (r.uv[a * 2] as f64, r.uv[a * 2 + 1] as f64);
                let ta = ((r.uv[b * 2] as f64 - ua) * (r.uv[c * 2 + 1] as f64 - va) - (r.uv[c * 2] as f64 - ua) * (r.uv[b * 2 + 1] as f64 - va)).abs();
                if wa > 0.0 && ta > 1e-14 { d.push((wa / ta).sqrt()); }
            }
            if !d.is_empty() {
                let k = d.len() / 50;
                let (_, v, _) = d.select_nth_unstable_by(k, |a, b| a.partial_cmp(b).unwrap());
                m_per_uv.push((r.image, *v));
            }
        }
        let mut v = Vec::with_capacity(nv * VERTEX_SIZE);
        for i in 0..nv {
            let p = (r.pos[i] - center).as_vec3();
            v.extend_from_slice(bytemuck::cast_slice(&[p.x, p.y, p.z]));
            let n = nrm[i].normalize_or_zero();
            let q = |x: f64| (x * 127.0).round().clamp(-127.0, 127.0) as i8 as u8;
            v.extend_from_slice(&[q(n.x), q(n.y), q(n.z), 0]);
            let (u, w) = if r.uv.len() >= i * 2 + 2 { (r.uv[i * 2], r.uv[i * 2 + 1]) } else { (0.0, 0.0) };
            v.extend_from_slice(bytemuck::cast_slice(&[u, w]));
        }
        ram += v.len() + r.idx.len() * 4;
        prims.push(Prim { vertices: v, indices: r.idx, image: r.image, wrap: r.wrap });
    }
    let mut gpu = ram;
    let mut images = Vec::new();
    for im in j["images"].as_array().into_iter().flatten() {
        let bytes = im["bufferView"].as_u64().map(|b| buffer_view(&g, b as usize).to_vec()).unwrap_or_default();
        let (w, h) = image::ImageReader::new(std::io::Cursor::new(&bytes)).with_guessed_format().ok().and_then(|r| r.into_dimensions().ok()).unwrap_or((0, 0));
        ram += bytes.len();
        gpu += (w * h * 4) as usize;
        let i = images.len();
        let texel_m = m_per_uv.iter().filter(|(im, _)| *im == Some(i)).map(|(_, m)| m / ((w.max(1) as f64) * (h.max(1) as f64)).sqrt()).fold(f64::INFINITY, f64::min);
        images.push(Image { bytes, w, h, texel_m });
    }
    Ok(Decoded { center, prims, images, ram_bytes: ram, gpu_bytes: gpu })
}

/// an encoded image to RGBA8
pub fn decode_image(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let img = image::load_from_memory(bytes).ok()?.to_rgba8();
    Some((img.width(), img.height(), img.into_raw()))
}
