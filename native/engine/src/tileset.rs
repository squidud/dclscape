//! The 3D Tiles tree and tile selection by screen-space error, matching
//! 3d-tiles-renderer's rules as the app's exporter uses them (loadAncestors
//! and loadSiblings off): a tile in view refines into its children while its
//! error in pixels is above the target, and leaves draw themselves.

use glam::{DMat3, DMat4, DVec3, DVec4};
use serde::Deserialize;

/// A tileset JSON, only the parts the engine uses. Parsing straight into this
/// instead of a generic JSON tree allocates a fraction of the memory: tileset
/// JSON is ~17 GB per Ultra frame 0, and generic trees of it piled up in RAM.
#[derive(Deserialize)]
pub struct TilesetJ {
    pub root: TileJ,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileJ {
    #[serde(default)]
    bounding_volume: BvJ,
    #[serde(default)]
    geometric_error: f64,
    #[serde(default)]
    refine: Option<String>,
    #[serde(default)]
    content: Option<ContentJ>,
    #[serde(default)]
    children: Vec<TileJ>,
    #[serde(default)]
    transform: Option<Vec<f64>>,
}

#[derive(Deserialize, Default)]
struct BvJ {
    #[serde(default, rename = "box")]
    bx: Option<Vec<f64>>,
    #[serde(default)]
    sphere: Option<Vec<f64>>,
}

#[derive(Deserialize)]
struct ContentJ {
    #[serde(default)]
    uri: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct Obb {
    pub center: DVec3,
    /// half axes (columns)
    pub axes: DMat3,
}

impl Obb {
    pub fn from_box(b: &[f64], xf: &DMat4) -> Obb {
        let c = DVec3::new(b[0], b[1], b[2]);
        let x = DVec3::new(b[3], b[4], b[5]);
        let y = DVec3::new(b[6], b[7], b[8]);
        let z = DVec3::new(b[9], b[10], b[11]);
        Obb { center: xf.transform_point3(c), axes: DMat3::from_cols(xf.transform_vector3(x), xf.transform_vector3(y), xf.transform_vector3(z)) }
    }
    pub fn from_sphere(s: &[f64], xf: &DMat4) -> Obb {
        let c = xf.transform_point3(DVec3::new(s[0], s[1], s[2]));
        let scale = xf.transform_vector3(DVec3::X).length().max(xf.transform_vector3(DVec3::Y).length()).max(xf.transform_vector3(DVec3::Z).length());
        let r = s[3] * scale;
        Obb { center: c, axes: DMat3::from_diagonal(DVec3::splat(r)) }
    }
    /// distance from a point to the box (0 inside)
    pub fn distance_to(&self, p: DVec3) -> f64 {
        let d = p - self.center;
        let mut sq = 0.0;
        for i in 0..3 {
            let a = self.axes.col(i);
            let len = a.length();
            if len == 0.0 {
                continue;
            }
            let t = d.dot(a / len);
            let ex = t.abs() - len;
            if ex > 0.0 {
                sq += ex * ex;
            }
        }
        sq.sqrt()
    }
    /// false if the box is entirely behind any plane (n·x + d >= 0 is inside)
    pub fn in_frustum(&self, planes: &[DVec4; 6]) -> bool {
        for p in planes {
            let n = p.truncate();
            let r = n.dot(self.axes.col(0)).abs() + n.dot(self.axes.col(1)).abs() + n.dot(self.axes.col(2)).abs();
            if n.dot(self.center) + p.w < -r {
                return false;
            }
        }
        true
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    None,
    Json,
    Glb,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum State {
    Unloaded,
    Loading,
    Ready,
    Failed,
}

/// one tile of the index (88 bytes: Ultra frame 0 has ~32M of them)
pub struct Node {
    pub first_child: u32,
    pub next_sibling: u32,
    pub geometric_error: f32,
    /// the bounding box: centre in full precision (Earth-centred metres), half axes in f32
    center: DVec3,
    axes: [f32; 9],
    /// index into Tree::xfs (shared: most tiles have their parent's transform)
    pub xf: u32,
    /// where the tile's absolute URL (without key/session) sits in Tree::urls, or NO_URL
    pub url: u64,
    pub kind: Kind,
    pub state: State,
    pub refine_add: bool,
}

impl Node {
    pub fn obb(&self) -> Obb {
        let a = &self.axes;
        Obb { center: self.center, axes: DMat3::from_cols_array(&[a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8]].map(|x| x as f64)) }
    }
}

/// Nodes in fixed blocks: a growing Vec would copy itself into one twice its
/// size (4 GB -> 8 GB, both held during the copy) as the index grows.
pub struct Nodes {
    blocks: Vec<Vec<Node>>,
    len: usize,
}

const BLOCK: usize = 1 << 20;
const _: () = assert!(std::mem::size_of::<Node>() == 88);

impl Nodes {
    fn new() -> Nodes {
        Nodes { blocks: Vec::new(), len: 0 }
    }
    pub fn len(&self) -> usize {
        self.len
    }
    fn push(&mut self, n: Node) {
        if self.len % BLOCK == 0 {
            self.blocks.push(Vec::with_capacity(BLOCK));
        }
        self.blocks.last_mut().unwrap().push(n);
        self.len += 1;
    }
    /// bytes reserved for nodes
    fn bytes(&self) -> usize {
        self.blocks.len() * BLOCK * std::mem::size_of::<Node>()
    }
}

impl std::ops::Index<usize> for Nodes {
    type Output = Node;
    fn index(&self, i: usize) -> &Node {
        &self.blocks[i / BLOCK][i % BLOCK]
    }
}

impl std::ops::IndexMut<usize> for Nodes {
    fn index_mut(&mut self, i: usize) -> &mut Node {
        &mut self.blocks[i / BLOCK][i % BLOCK]
    }
}

/// One camera as tile selection sees it.
pub struct CamInfo {
    pub position: DVec3,
    /// geometric error over distance times this = error in pixels: (2 tan(vfov/2)) / height_full
    pub sse_den: f64,
    pub planes: [DVec4; 6],
    /// orthographic camera (sun shadows): metres per pixel (error = geometric error / this); 0 = perspective.
    /// It decides only where no perspective camera looks
    pub ortho_px: f64,
    /// tiles whose geometric error (m) is no more than this are fine enough for this camera at any distance
    pub enough: f64,
}

pub struct Tree {
    pub nodes: Nodes,
    pub xfs: Vec<DMat4>,
    /// tile URLs live in a temporary file, not RAM (32M of them is ~8 GB)
    urls: Urls,
}

pub const NONE: u32 = u32::MAX;
pub const NO_URL: u64 = u64::MAX;

struct Urls {
    file: std::fs::File,
    path: std::path::PathBuf,
    len: u64,
    buf: Vec<u8>,
}

impl Drop for Urls {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

impl Tree {
    pub fn new() -> anyhow::Result<Tree> {
        let path = crate::fsx::own_name(&std::env::temp_dir(), "dcl-engine-urls-");
        let file = crate::fsx::scratch_file(&path)?;
        Ok(Tree { nodes: Nodes::new(), xfs: vec![DMat4::IDENTITY], urls: Urls { file, path, len: 0, buf: Vec::new() } })
    }

    fn put_url(&mut self, u: &str) -> u64 {
        let off = self.urls.len + self.urls.buf.len() as u64;
        self.urls.buf.extend_from_slice(u.as_bytes());
        (off << 16) | (u.len() as u64 & 0xffff)
    }

    /// An address that isn't stored is a tile missing from the picture: the render ends instead.
    fn flush_urls(&mut self) -> anyhow::Result<()> {
        use crate::fsx::FileExt;
        let u = &mut self.urls;
        let mut done = 0;
        while done < u.buf.len() {
            let n = u.file.seek_write(&u.buf[done..], u.len + done as u64).and_then(|n| if n == 0 { Err(std::io::ErrorKind::WriteZero.into()) } else { Ok(n) });
            done += n.map_err(|e| anyhow::anyhow!("render stopped: the map's list of tiles could not be stored in the temporary folder ({e})"))?;
        }
        u.len += u.buf.len() as u64;
        u.buf.clear();
        Ok(())
    }

    /// a tile's absolute URL ("" if it has none)
    pub fn url(&self, i: u32) -> String {
        use crate::fsx::FileExt;
        let r = self.nodes[i as usize].url;
        if r == NO_URL {
            return String::new();
        }
        let (off, len) = (r >> 16, (r & 0xffff) as usize);
        let mut v = vec![0u8; len];
        if off >= self.urls.len {
            let o = (off - self.urls.len) as usize;
            v.copy_from_slice(&self.urls.buf[o..o + len]);
        } else {
            let mut done = 0;
            while done < len {
                match self.urls.file.seek_read(&mut v[done..], off + done as u64) {
                    Ok(0) | Err(_) => return String::new(),
                    Ok(n) => done += n,
                }
            }
        }
        String::from_utf8(v).unwrap_or_default()
    }

    /// (nodes, bytes the tree holds in RAM, bytes of URLs on disk)
    pub fn footprint(&self) -> (usize, usize, u64) {
        (self.nodes.len(), self.nodes.bytes() + self.xfs.capacity() * 128, self.urls.len)
    }

    /// Add a tileset JSON's tiles under `parent` (NONE for the root). `base` is the JSON's URL.
    pub fn add_tileset(&mut self, json: &TilesetJ, base: &url::Url, parent: u32) -> anyhow::Result<u32> {
        let parent_xf = if parent == NONE { 0 } else { self.nodes[parent as usize].xf };
        let id = self.add_tile(&json.root, base, parent_xf, false);
        if parent != NONE {
            let mut c = self.nodes[parent as usize].first_child;
            if c == NONE {
                self.nodes[parent as usize].first_child = id;
            } else {
                while self.nodes[c as usize].next_sibling != NONE { c = self.nodes[c as usize].next_sibling; }
                self.nodes[c as usize].next_sibling = id;
            }
        }
        self.flush_urls()?;
        Ok(id)
    }

    fn add_tile(&mut self, t: &TileJ, base: &url::Url, parent_xf_i: u32, parent_add: bool) -> u32 {
        let mut xf_i = parent_xf_i;
        if let Some(a) = t.transform.as_deref() {
            if a.len() == 16 {
                self.xfs.push(self.xfs[parent_xf_i as usize] * DMat4::from_cols_slice(a));
                xf_i = (self.xfs.len() - 1) as u32;
            }
        }
        let xf = self.xfs[xf_i as usize];
        let bv = &t.bounding_volume;
        let obb = if let Some(a) = bv.bx.as_deref().filter(|a| a.len() >= 12) {
            Obb::from_box(a, &xf)
        } else if let Some(a) = bv.sphere.as_deref().filter(|a| a.len() >= 4) {
            Obb::from_sphere(a, &xf)
        } else {
            // region (the globe root): treat as the whole Earth
            Obb { center: DVec3::ZERO, axes: DMat3::from_diagonal(DVec3::splat(6.5e6)) }
        };
        let content = t.content.as_ref().and_then(|c| c.uri.as_deref().or(c.url.as_deref())).and_then(|u| base.join(u).ok()).map(|mut u| {
            if u.query().is_some_and(|q| q.contains("session=") || q.contains("key=")) {
                let keep: Vec<(String, String)> = u.query_pairs().filter(|(k, _)| k != "key" && k != "session").map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
                if keep.is_empty() { u.set_query(None); } else { u.query_pairs_mut().clear().extend_pairs(keep); }
            }
            u
        });
        let kind = match &content {
            None => Kind::None,
            Some(u) => {
                if u.path().ends_with(".json") {
                    Kind::Json
                } else {
                    Kind::Glb
                }
            }
        };
        let refine_add = match t.refine.as_deref() {
            Some(r) => r.eq_ignore_ascii_case("ADD"),
            None => parent_add,
        };
        let id = self.nodes.len() as u32;
        let url = match &content { Some(u) => self.put_url(u.as_str()), None => NO_URL };
        let a = obb.axes.to_cols_array().map(|x| x as f32);
        self.nodes.push(Node {
            first_child: NONE,
            next_sibling: NONE,
            geometric_error: t.geometric_error as f32,
            center: obb.center,
            axes: a,
            xf: xf_i,
            url,
            kind,
            state: State::Unloaded,
            refine_add,
        });
        let mut prev = NONE;
        for c in &t.children {
            let k = self.add_tile(c, base, xf_i, refine_add);
            if prev == NONE { self.nodes[id as usize].first_child = k; } else { self.nodes[prev as usize].next_sibling = k; }
            prev = k;
        }
        id
    }

    /// push children in file order (as extending with the old child list did)
    fn push_children(&self, i: u32, stack: &mut Vec<u32>) {
        let mut c = self.nodes[i as usize].first_child;
        while c != NONE {
            stack.push(c);
            c = self.nodes[c as usize].next_sibling;
        }
    }

    /// The tiles to draw for these cameras (`draw`) and those that must load first (`need`).
    pub fn select(&self, root: u32, cams: &[CamInfo], target: f64, draw: &mut Vec<u32>, need: &mut Vec<u32>) {
        let mut stack = vec![root];
        while let Some(i) = stack.pop() {
            let n = &self.nodes[i as usize];
            let obb = n.obb();
            let mut in_view = false;
            let mut err: f64 = 0.0;
            let (mut seen, mut ortho) = (false, 0.0f64);
            for c in cams {
                if obb.in_frustum(&c.planes) {
                    in_view = true;
                    let d = obb.distance_to(c.position);
                    if c.ortho_px > 0.0 { ortho = ortho.max(n.geometric_error as f64 / c.ortho_px); continue; }
                    seen = true;
                    let e = if d == 0.0 { f64::INFINITY } else { n.geometric_error as f64 / (d * c.sse_den) };
                    if n.geometric_error as f64 > c.enough { err = err.max(e); }
                }
            }
            if !in_view {
                continue;
            }
            if !seen { err = ortho; }
            if n.kind == Kind::Json {
                match n.state {
                    State::Ready => self.push_children(i, &mut stack),
                    State::Failed => {}
                    _ => need.push(i),
                }
                continue;
            }
            let refine = err > target && n.first_child != NONE;
            if refine {
                self.push_children(i, &mut stack);
            }
            if (!refine || n.refine_add) && n.kind == Kind::Glb {
                match n.state {
                    State::Ready => draw.push(i),
                    State::Failed => {}
                    _ => need.push(i),
                }
            }
        }
    }
}

/// Frustum planes (n·x + d >= 0 inside) of a view-projection matrix (clip = vp * world, depth 0..1).
pub fn frustum_planes(vp: &DMat4) -> [DVec4; 6] {
    let r0 = vp.row(0);
    let r1 = vp.row(1);
    let r2 = vp.row(2);
    let r3 = vp.row(3);
    // an infinite far plane has no normal: keep it as "always inside"
    let norm = |p: DVec4| {
        let l = p.truncate().length();
        if l < 1e-12 { DVec4::new(0.0, 0.0, 0.0, 1.0) } else { p / l }
    };
    [norm(r3 + r0), norm(r3 - r0), norm(r3 + r1), norm(r3 - r1), norm(r2), norm(r3 - r2)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_that_cannot_be_stored_end_the_job() {
        let mut t = Tree::new().unwrap();
        let r = t.put_url("https://example.test/a.glb");
        t.flush_urls().unwrap();
        assert_eq!(t.urls.len, 26);
        assert!(t.urls.buf.is_empty() && r != NO_URL);
        // a disk that takes nothing more (here: a file opened for reading only)
        t.put_url("https://example.test/b.glb");
        let own = std::mem::replace(&mut t.urls.file, std::fs::File::open(&t.urls.path).unwrap());
        let e = t.flush_urls().unwrap_err().to_string();
        assert!(e.contains("could not be stored"), "{e}");
        drop(own);
    }
}
