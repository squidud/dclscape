//! One export job: frames along a camera move.
//!
//! Per frame: settle the frame's tile selection (downloads go to a temporary
//! file on disk, deleted when the job ends; Google allows keeping tiles 4 h).
//! Then per piece of the frame:
//!   1. occluders = the tiles visible last frame (first frame: the nearest ones)
//!   2. draw the occluders depth-only for every sub-frame, read the depth back,
//!      and build a depth pyramid per sub-frame
//!   3. a tile whose box is behind the occluders in every sub-frame cannot
//!      change a pixel: skip it (no decode, no upload, no draw)
//!   4. decode + upload what's left (texture levels the GPU will sample only),
//!      draw all sub-frames, and note which tiles were front-most somewhere.

use crate::decode::{self, Decoded};
use crate::gpu::{self, Gpu, Rect, MARGIN};
use crate::guard::Guard;
use crate::net::{self, Net};
use crate::tileset::{self, CamInfo, Kind, State, Tree, NONE};
use crossbeam_channel::{unbounded, Receiver, Sender};
use glam::{DMat4, DVec3, DVec4};
use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;

#[derive(Deserialize, serde::Serialize, Clone)]
pub struct Job {
    /// camera to tileset frame, column-major (three.js elements)
    pub camera: Vec<f64>,
    pub vfov_deg: f64,
    pub width: u32,
    pub height: u32,
    pub error_target: f64,
    pub frames: u32,
    /// camera-local metres per frame
    pub step: [f64; 3],
    pub samples: u32,
    /// fraction of a frame the shutter is open
    pub shutter: f64,
    pub gpu_budget_mb: u64,
    /// decoded tiles kept in RAM between frames
    #[serde(default = "dec_budget")]
    pub ram_budget_mb: u64,
    pub concurrency: usize,
    pub out_dir: String,
    /// only download the tile index; count each frame's tiles and how many are new
    #[serde(default)]
    pub index_only: bool,
    /// only this part of the frame [x, y, w, h]
    #[serde(default)]
    pub region: Option<[u32; 4]>,
    /// upload only the texture levels the GPU will sample (off = full chains, the reference)
    #[serde(default = "yes")]
    pub mip_skip: bool,
    /// skip tiles hidden behind others in every sub-frame (off = draw all, the reference)
    #[serde(default = "yes")]
    pub cull: bool,
    /// the most memory the engine process may use, MB; 0 = automatic (60% of the
    /// computer's memory). Past it, or when the computer itself runs low, the job
    /// stops instead of pushing the system into swap (see guard.rs)
    #[serde(default)]
    pub max_ram_mb: u64,
}

fn yes() -> bool {
    true
}
fn dec_budget() -> u64 {
    8000
}

/// bytes a tile takes on the GPU with its images from these levels
fn gpu_est(d: &Decoded, lv: &[u32]) -> u64 {
    let geo: u64 = d.prims.iter().map(|p| (p.vertices.len() + p.indices.len() * 4) as u64).sum();
    let tex: u64 = d.images.iter().zip(lv).map(|(im, l)| ((im.w >> l).max(1) as u64) * ((im.h >> l).max(1) as u64) * 4 * 4 / 3).sum();
    geo + tex
}

/// Google lets clients keep tiles 4 h (Cache-Control: private, max-age=14400)
pub const KEEP_MS: u64 = 4 * 3600 * 1000;

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// downloaded tiles in one file on disk for the length of a run (kept at most 4 h).
/// Not reused across runs: Google gives every tile a new URL each session (measured
/// 2026-12-10: 0 of 866k URLs repeated across 3 runs), so the file starts empty each run.
/// (an index file maps each tile's URL to where its bytes are and when it came)
struct Disk {
    file: std::fs::File,
    idx: std::fs::File,
    len: u64,
    /// node -> (offset, length, downloaded at)
    at: HashMap<u32, (u64, u32, u64)>,
    /// url -> (offset, length, downloaded at), from earlier runs
    cached: HashMap<String, (u64, u32, u64)>,
}

impl Disk {
    fn open() -> anyhow::Result<Disk> {
        use std::io::BufRead;
        let dir = std::env::temp_dir().join("dcl-engine-cache");
        std::fs::create_dir_all(&dir)?;
        let (bin, idxp) = (dir.join("tiles.bin"), dir.join("tiles.idx"));
        let now = now_ms();
        let mut cached = HashMap::new();
        let file_len = std::fs::metadata(&bin).map(|m| m.len()).unwrap_or(0);
        if let Ok(f) = std::fs::File::open(&idxp) {
            for line in std::io::BufReader::new(f).lines().map_while(Result::ok) {
                let mut it = line.splitn(4, ' ');
                let (Some(o), Some(l), Some(t), Some(u)) = (it.next(), it.next(), it.next(), it.next()) else { continue };
                let (Ok(o), Ok(l), Ok(t)) = (o.parse::<u64>(), l.parse::<u32>(), t.parse::<u64>()) else { continue };
                if now.saturating_sub(t) < KEEP_MS && o + l as u64 <= file_len {
                    cached.insert(u.to_string(), (o, l, t));
                }
            }
        }
        // nothing still fresh: start the files over
        // (URLs never repeat across sessions: see above)
        cached.clear();
        let fresh = false;
        let file = std::fs::File::options().read(true).write(true).create(true).truncate(!fresh).open(&bin)?;
        if !fresh {
            std::fs::write(&idxp, b"")?;
        }
        let idx = std::fs::File::options().append(true).create(true).open(&idxp)?;
        let len = if fresh { file_len } else { 0 };
        Ok(Disk { file, idx, len, at: HashMap::new(), cached })
    }
    fn put(&mut self, node: u32, url: &str, b: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        use crate::fsx::FileExt;
        let mut done = 0;
        while done < b.len() {
            done += self.file.seek_write(&b[done..], self.len + done as u64)?;
        }
        let t = now_ms();
        writeln!(self.idx, "{} {} {} {}", self.len, b.len(), t, url)?;
        self.at.insert(node, (self.len, b.len() as u32, t));
        self.len += b.len() as u64;
        Ok(())
    }
    /// use an earlier run's copy of this tile if it is still fresh
    fn adopt(&mut self, node: u32, url: &str) -> bool {
        match self.cached.get(url) {
            Some(e) if now_ms().saturating_sub(e.2) < KEEP_MS => {
                self.at.insert(node, *e);
                true
            }
            _ => false,
        }
    }
    /// tiles past 4 h: forget them (they download again when needed)
    fn expire(&mut self) -> Vec<u32> {
        let now = now_ms();
        let old: Vec<u32> = self.at.iter().filter(|(_, e)| now.saturating_sub(e.2) >= KEEP_MS).map(|(k, _)| *k).collect();
        for k in &old {
            self.at.remove(k);
        }
        self.cached.retain(|_, e| now.saturating_sub(e.2) < KEEP_MS);
        old
    }
    fn get(&self, node: u32) -> Option<Vec<u8>> {
        use crate::fsx::FileExt;
        let (off, len, _) = *self.at.get(&node)?;
        let mut v = vec![0u8; len as usize];
        let mut done = 0;
        while done < v.len() {
            let n = self.file.seek_read(&mut v[done..], off + done as u64).ok()?;
            if n == 0 {
                return None;
            }
            done += n;
        }
        Some(v)
    }
    fn size_of(&self, node: u32) -> u64 {
        self.at.get(&node).map_or(0, |x| x.1 as u64)
    }
}

enum Ready {
    Json(u32, tileset::TilesetJ, url::Url),
    Failed(u32, String),
}

struct Store {
    tree: Tree,
    root: u32,
    disk: Disk,
    /// decoded tiles (geometry + encoded images) with the frame they were last used
    dec: HashMap<u32, (Arc<Decoded>, u64)>,
    dec_bytes: usize,
    loading: usize,
    failed: usize,
    /// tiles that failed for a passing reason and went back in the queue
    retried: usize,
    index_only: bool,
    /// decoded mip chains kept between frames (only the levels in use)
    mips: HashMap<u32, Vec<Option<decode::MipChain>>>,
    mip_bytes: usize,
    guard: Arc<Guard>,
    /// most downloads and tileset parses under way at once
    max_loading: usize,
    /// Job.ram_budget_mb in bytes: decoded tiles + mip chains, held to it within a frame too
    ram_budget: u64,
    /// cache bytes freed since the allocator last gave memory back (see collect_if_due)
    freed_since_collect: usize,
}

pub type Status = Arc<Mutex<String>>;

/// the job's log file (out_dir/engine.log): kept on disk so a run can be read
/// after anything, a reboot included
static LOG_FILE: Mutex<Option<std::fs::File>> = Mutex::new(None);

/// when the job last logged (ms since the Unix epoch): the watchdog's sign of progress
static LAST_LOG: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// write a line where the job's log goes and end the job process at once. For states the engine
/// cannot come back from (a lost graphics card, a stall), so the render stops with a message
/// instead of hanging. PC run 2026-12-11: the NVIDIA driver reported a GPU error (nvlddmkm 153),
/// the device was lost, and wgpu deadlocked in its own clean-up (Device::lose -> Buffer::destroy
/// waiting on a lock): 0% CPU, no log, until killed by hand.
pub fn fatal(s: &str) -> ! {
    println!("ERROR: {s}");
    if let Some(f) = LOG_FILE.lock().as_mut() {
        use std::io::Write;
        let _ = writeln!(f, "ERROR: {s}");
        let _ = f.sync_data();
    }
    std::process::exit(3);
}

/// end the job if nothing has been logged for this long (every phase logs at least every few s)
const STALL_SECS: u64 = 180;

fn start_watchdog() {
    LAST_LOG.store(now_ms(), Ordering::Relaxed);
    std::thread::Builder::new().name("watchdog".into()).spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(5));
        let quiet = now_ms().saturating_sub(LAST_LOG.load(Ordering::Relaxed)) / 1000;
        if quiet >= STALL_SECS {
            fatal(&format!("render stopped: no progress for {quiet} s (the graphics card may have stopped responding)"));
        }
    }).ok();
}

fn log(status: &Status, s: String) {
    LAST_LOG.store(now_ms(), Ordering::Relaxed);
    println!("{s}");
    if let Some(f) = LOG_FILE.lock().as_mut() {
        use std::io::Write;
        let _ = writeln!(f, "{s}");
        let _ = f.sync_data();
    }
    *status.lock() = s;
}

fn cam_infos(cams: &[DMat4], piece: &Rect, job: &Job) -> Vec<CamInfo> {
    let vf = job.vfov_deg.to_radians();
    let proj = gpu::projection(vf, job.width as f64 / job.height as f64, 0.5);
    let sse_den = 2.0 * (vf * 0.5).tan() / job.height as f64;
    cams.iter().map(|c| {
        let vp = gpu::crop(piece, job.width, job.height, (0.0, 0.0)) * proj * c.inverse();
        CamInfo { position: c.w_axis.truncate(), sse_den, planes: tileset::frustum_planes(&vp) }
    }).collect()
}

/// min-depth pyramid of one sub-frame's occluder depth (reversed Z: smaller = farther)
struct Hiz {
    levels: Vec<(u32, u32, Vec<f32>)>,
}

impl Hiz {
    fn build(d: Vec<f32>, w: u32, h: u32) -> Hiz {
        let mut levels = vec![(w, h, d)];
        loop {
            let (w, h, src) = levels.last().unwrap();
            let (w, h) = (*w, *h);
            if w <= 1 && h <= 1 {
                break;
            }
            let (nw, nh) = (w.div_ceil(2), h.div_ceil(2));
            let mut out = vec![0f32; (nw * nh) as usize];
            out.par_chunks_mut(nw as usize).enumerate().for_each(|(y, row)| {
                let y = y as u32;
                let (y0, y1) = (y * 2, (y * 2 + 1).min(h - 1));
                for (x, o) in row.iter_mut().enumerate() {
                    let x = x as u32;
                    let (x0, x1) = (x * 2, (x * 2 + 1).min(w - 1));
                    *o = src[(y0 * w + x0) as usize].min(src[(y0 * w + x1) as usize]).min(src[(y1 * w + x0) as usize]).min(src[(y1 * w + x1) as usize]);
                }
            });
            levels.push((nw, nh, out));
        }
        Hiz { levels }
    }
    /// farthest occluder depth over a pixel rect (inclusive)
    fn far(&self, x0: u32, y0: u32, x1: u32, y1: u32) -> f32 {
        let mut k = 0;
        while k + 1 < self.levels.len() && ((x1 >> k) - (x0 >> k) > 3 || (y1 >> k) - (y0 >> k) > 3) {
            k += 1;
        }
        let (w, h, v) = &self.levels[k];
        let mut m = f32::INFINITY;
        for y in (y0 >> k)..=(y1 >> k).min(h - 1) {
            for x in (x0 >> k)..=(x1 >> k).min(w - 1) {
                m = m.min(v[(y * w + x) as usize]);
            }
        }
        m
    }
}

/// true if the box is behind the occluders (or off-screen) in every sub-frame
fn hidden(obb: &tileset::Obb, vps: &[DMat4], hiz: &[Hiz], pw: u32, ph: u32) -> bool {
    let a = [obb.axes.col(0), obb.axes.col(1), obb.axes.col(2)];
    let corners: Vec<DVec3> = (0..8).map(|i| obb.center + a[0] * if i & 1 == 0 { -1.0 } else { 1.0 } + a[1] * if i & 2 == 0 { -1.0 } else { 1.0 } + a[2] * if i & 4 == 0 { -1.0 } else { 1.0 }).collect();
    for (vp, hz) in vps.iter().zip(hiz) {
        let (mut minx, mut miny, mut maxx, mut maxy, mut near) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, 0f64);
        for c in &corners {
            let p: DVec4 = *vp * c.extend(1.0);
            if p.w <= 1e-6 {
                return false; // reaches behind the camera
            }
            let (x, y) = ((p.x / p.w * 0.5 + 0.5) * pw as f64, (0.5 - p.y / p.w * 0.5) * ph as f64);
            minx = minx.min(x);
            maxx = maxx.max(x);
            miny = miny.min(y);
            maxy = maxy.max(y);
            near = near.max(p.z / p.w);
        }
        if maxx < 0.0 || maxy < 0.0 || minx > pw as f64 || miny > ph as f64 {
            continue; // off this sub-frame
        }
        let x0 = (minx.floor() - 1.0).max(0.0) as u32;
        let y0 = (miny.floor() - 1.0).max(0.0) as u32;
        let x1 = (maxx.ceil() + 1.0).min(pw as f64 - 1.0) as u32;
        let y1 = (maxy.ceil() + 1.0).min(ph as f64 - 1.0) as u32;
        let far = hz.far(x0, y0, x1, y1) as f64;
        if !(near * (1.0 + 1e-5) < far) {
            return false;
        }
    }
    true
}

impl Store {
    fn pump(&mut self, net: &Net, ch: &Chans, block: bool) {
        let timeout = std::time::Duration::from_millis(if block { 20 } else { 0 });
        let started = Instant::now();
        loop {
            let mut got = false;
            crossbeam_channel::select! {
                recv(ch.dl_rx) -> d => {
                    let Ok(d) = d else { break };
                    got = true;
                    let n = &self.tree.nodes[d.node as usize];
                    match d.result {
                        Err(e) => { let _ = ch.rd_tx.send(Ready::Failed(d.node, e)); }
                        Ok(bytes) => {
                            if n.kind == Kind::Json {
                                let url = self.tree.url(d.node);
                                let tx = ch.rd_tx.clone();
                                rayon::spawn(move || {
                                    let r = match (serde_json::from_slice::<tileset::TilesetJ>(&bytes), url::Url::parse(&url)) {
                                        (Ok(v), Ok(u)) => Ready::Json(d.node, v, u),
                                        _ => Ready::Failed(d.node, "bad json".into()),
                                    };
                                    let _ = tx.send(r);
                                });
                            } else {
                                self.loading -= 1;
                                let url = self.tree.url(d.node);
                                match self.disk.put(d.node, &url, &bytes) {
                                    Ok(()) => self.tree.nodes[d.node as usize].state = State::Ready,
                                    Err(e) => { self.failed += 1; eprintln!("disk write failed: {e}"); self.tree.nodes[d.node as usize].state = State::Failed; }
                                }
                            }
                        }
                    }
                }
                recv(ch.rd_rx) -> r => {
                    let Ok(r) = r else { break };
                    got = true;
                    self.loading -= 1;
                    match r {
                        Ready::Json(i, v, u) => {
                            let _ = self.tree.add_tileset(&v, &u, i);
                            self.tree.nodes[i as usize].state = State::Ready;
                        }
                        // rate-limited or a server hiccup even after net's back-off: try it again later
                        Ready::Failed(i, e) if e.contains("429") || e.contains("HTTP 5") || !e.starts_with("HTTP") => {
                            self.retried += 1;
                            self.tree.nodes[i as usize].state = State::Unloaded;
                        }
                        Ready::Failed(i, e) => {
                            self.failed += 1;
                            if self.failed < 20 { eprintln!("tile failed: {} ({})", net::bare(&self.tree.url(i)), e); }
                            self.tree.nodes[i as usize].state = State::Failed;
                        }
                    }
                }
                default(timeout) => break,
            }
            if !block && !got { break; }
            // keep draining for up to half a second: re-walking the tree after
            // every tile starves the decoders and queues downloads in memory
            if self.loading == 0 || started.elapsed().as_millis() > 500 { break; }
        }
    }

    /// load everything these cameras need; returns the tiles to draw
    /// drop the decoded-tile and mip caches (rebuilt from the disk file when needed)
    /// back under the RAM budget now, oldest first, this frame's tiles included (they are on the
    /// GPU already; a later re-upload decodes them again), never those in `protect`
    fn trim_to_budget(&mut self, protect: &HashSet<u32>) {
        if (self.dec_bytes + self.mip_bytes) as u64 <= self.ram_budget {
            return;
        }
        let before = self.dec_bytes + self.mip_bytes;
        let mut v: Vec<(u64, u32)> = self.dec.iter().map(|(k, (_, f))| (*f, *k)).collect();
        v.extend(self.mips.keys().filter(|k| !self.dec.contains_key(k)).map(|k| (0, *k)));
        v.sort_unstable();
        for (_, k) in v {
            if (self.dec_bytes + self.mip_bytes) as u64 <= self.ram_budget { break; }
            if protect.contains(&k) { continue; }
            if let Some((d, _)) = self.dec.remove(&k) { self.dec_bytes -= d.ram_bytes; }
            if let Some(c) = self.mips.remove(&k) { self.mip_bytes -= c.iter().flatten().map(|x| x.bytes()).sum::<usize>(); }
        }
        self.freed_since_collect += before.saturating_sub(self.dec_bytes + self.mip_bytes);
        self.collect_if_due();
    }

    /// give freed cache memory back to the OS once enough has piled up. mimalloc only does that on a
    /// collect: `--alloc-test` (2026-12-11) freed 10.7 of 16.1 GB and the allocator still held all
    /// 18.0 GB until mi_collect, then 8.2 GB. Without it the PC run held ~11 GB more than it used,
    /// which is what pushed the process toward the guard's hold line and kept the cache at ~17 GB.
    fn collect_if_due(&mut self) {
        if self.freed_since_collect >= 512 << 20 {
            self.freed_since_collect = 0;
            crate::mem::release_all();
        }
    }

    /// memory high (guard HOLD): free just enough of the RAM cache to get the process back to 75% of
    /// its limit, oldest first, and lower the cache's limit to match so it doesn't grow straight
    /// back. Emptying it all (shed) made every frame decode ~186k tiles again (PC run 2026-12-11:
    /// 7 holds in 5 frames, ~31 s of each frame redoing decode + textures).
    fn ease(&mut self) {
        let own = self.guard.last.lock().0;
        let target = self.guard.limit / 100 * 75;
        let cache = (self.dec_bytes + self.mip_bytes) as u64;
        let goal = cache.saturating_sub(own.saturating_sub(target));
        self.ram_budget = goal.min(self.ram_budget).max(512 << 20);
        let keep = self.ram_budget;
        self.ram_budget = goal;
        self.trim_to_budget(&HashSet::new());
        self.ram_budget = keep;
        self.dec.shrink_to_fit();
        self.mips.shrink_to_fit();
        crate::mem::release_all();
    }

    fn shed(&mut self) {
        self.dec.clear();
        self.dec.shrink_to_fit();
        self.dec_bytes = 0;
        self.mips.clear();
        self.mips.shrink_to_fit();
        self.mip_bytes = 0;
        crate::mem::release();
    }

    fn settle(&mut self, cams: &[CamInfo], target: f64, net: &Net, ch: &Chans, status: &Status, what: &str) -> anyhow::Result<Vec<u32>> {
        let t0 = Instant::now();
        let mut last_log = Instant::now();
        loop {
            self.guard.ok()?;
            // downloads in flight and parsed tilesets waiting are capped: queueing every
            // needed tile at once (50k+) let finished downloads and parsed JSON pile up in RAM
            let holding = self.guard.level() == crate::guard::Level::Hold;
            if holding && (self.dec_bytes > 0 || self.mip_bytes > 0) {
                self.ease();
            }
            let cap = if holding { (self.max_loading / 8).max(4) } else { self.max_loading };
            let (mut draw, mut need) = (Vec::new(), Vec::new());
            self.tree.select(self.root, cams, target, &mut draw, &mut need);
            let mut pending = 0;
            for i in need {
                let state = self.tree.nodes[i as usize].state;
                // the URL is read from disk only for a tile about to load
                let url = if state == State::Unloaded && (self.loading < cap || !self.disk.cached.is_empty()) { self.tree.url(i) } else { String::new() };
                let n = &mut self.tree.nodes[i as usize];
                if self.index_only && n.kind == Kind::Glb {
                    draw.push(i);
                    continue;
                }
                if n.state == State::Unloaded && n.kind == Kind::Glb && !url.is_empty() && self.disk.adopt(i, &url) {
                    n.state = State::Ready;
                    continue;
                }
                if n.state == State::Unloaded && self.loading < cap {
                    n.state = State::Loading;
                    self.loading += 1;
                    net.fetch(i, &url, ch.dl_tx.clone());
                }
                pending += 1;
            }
            if pending == 0 {
                return Ok(draw);
            }
            self.pump(net, ch, true);
            if last_log.elapsed().as_secs_f64() > 2.0 {
                last_log = Instant::now();
                let (live, _) = crate::mem::live_and_peak();
                log(status, format!("{what}: {:.0}s | draw {} pending {} loading {} | disk {} MB | net {} MB {} req | nodes {} ({} MB) | Rust live {} MB | {}", t0.elapsed().as_secs_f64(), draw.len(), pending, self.loading, self.disk.len >> 20, net.bytes.load(Ordering::Relaxed) >> 20, net.requests.load(Ordering::Relaxed), self.tree.nodes.len(), self.tree.footprint().1 >> 20, live >> 20, self.guard.describe()));
            }
        }
    }

    /// decode (from disk, on all cores) whichever of these aren't decoded yet
    fn ensure_decoded(&mut self, ids: &[u32], frame: u64) -> usize {
        let missing: Vec<u32> = ids.iter().copied().filter(|i| !self.dec.contains_key(i)).collect();
        let (disk, tree) = (&self.disk, &self.tree);
        let got: Vec<(u32, Decoded)> = missing.par_iter().filter_map(|i| {
            let b = disk.get(*i)?;
            let xf = tree.xfs[tree.nodes[*i as usize].xf as usize];
            decode::decode_glb(&b, &xf).ok().map(|d| (*i, d))
        }).collect();
        for (i, d) in got {
            self.dec_bytes += d.ram_bytes;
            self.dec.insert(i, (Arc::new(d), frame));
        }
        for i in ids {
            if let Some(e) = self.dec.get_mut(i) {
                e.1 = frame;
            }
        }
        missing.len()
    }

    /// rough GPU bytes for a tile (decoded: exact at its levels; else from its download size)
    fn est(&self, i: u32, levels: &HashMap<u32, Vec<u32>>) -> u64 {
        match (self.dec.get(&i), levels.get(&i)) {
            (Some((d, _)), Some(lv)) => gpu_est(d, lv),
            _ => self.disk.size_of(i) * 2,
        }
    }
}

struct Chans {
    dl_tx: Sender<net::Done>,
    dl_rx: Receiver<net::Done>,
    rd_tx: Sender<Ready>,
    rd_rx: Receiver<Ready>,
}

/// replace piece `i` by its quarters; each starts from `visible` (the parent's visible tiles,
/// filtered to the quarter's own candidates when used) instead of probing again
fn split_piece(pieces: &mut Vec<Rect>, i: usize, vis: &mut HashMap<Rect, HashSet<u32>>, parent_of: &mut HashMap<Rect, Rect>, visible: &[u32]) {
    let p = pieces[i];
    let s = split(&p);
    vis.remove(&p);
    let v: HashSet<u32> = visible.iter().copied().collect();
    for c in &s {
        parent_of.insert(*c, p);
        if !v.is_empty() { vis.insert(*c, v.clone()); }
    }
    pieces.splice(i..i + 1, s);
}

fn split(p: &Rect) -> Vec<Rect> {
    let (w0, h0) = (p.w / 2, p.h / 2);
    vec![
        Rect { x: p.x, y: p.y, w: w0, h: h0 },
        Rect { x: p.x + w0, y: p.y, w: p.w - w0, h: h0 },
        Rect { x: p.x, y: p.y + h0, w: w0, h: p.h - h0 },
        Rect { x: p.x + w0, y: p.y + h0, w: p.w - w0, h: p.h - h0 },
    ]
}

pub struct Auth {
    pub key: String,
    pub ion_token: String,
    pub ion_asset: String,
}

/// the Google key: given, or handed out by Cesium ion for its Google asset
fn resolve_key(auth: Auth) -> anyhow::Result<String> {
    if !auth.key.is_empty() || auth.ion_token.is_empty() {
        return Ok(auth.key);
    }
    let ion = Net::new(String::new(), 1);
    let mut u = url::Url::parse(&format!("https://api.cesium.com/v1/assets/{}/endpoint", auth.ion_asset))?;
    u.query_pairs_mut().append_pair("access_token", &auth.ion_token);
    let j: serde_json::Value = serde_json::from_slice(&ion.get_now(u.as_str())?)?;
    let gu = j["options"]["url"].as_str().ok_or_else(|| anyhow::anyhow!("ion asset is not Google's tiles"))?;
    let gu = url::Url::parse(gu)?;
    let key = gu.query_pairs().find(|(k, _)| k == "key").map(|(_, v)| v.into_owned()).ok_or_else(|| anyhow::anyhow!("no key from ion"))?;
    Ok(key)
}

#[derive(Default)]
struct Times {
    decode: f64,
    build: f64,
    upload: f64,
    cull: f64,
    render: f64,
    decoded: usize,
    uploads: usize,
}

/// texture levels, decode, mip chains and upload for these tiles (all must be on the GPU after)
/// Decodes and uploads `ids` 256 at a time, trimming the decoded tiles and mip chains back to the
/// RAM budget after each chunk. (Mac run 2, 2026-12-10: the 79,080 occluders of Tokyo frame 0
/// were decoded in one go and took the process from 2.1 to 14.5 GB in seconds; the RAM budget
/// was only applied at the end of a frame.)
/// With `stop_if_full`, returns Ok(false) as soon as the set will not fit in the GPU budget
/// (nothing in `keep` can be evicted), so the caller splits the piece instead of overfilling.
fn ensure_on_gpu(st: &mut Store, g: &mut Gpu, ids: &[u32], levels: &mut HashMap<u32, Vec<u32>>, lv_of: &(dyn Fn(&Decoded, u32) -> Vec<u32> + Sync), mip_skip: bool, frame: u64, keep: &HashSet<u32>, tm: &mut Times, stop_if_full: bool, status: &Status, what: &str) -> anyhow::Result<bool> {
    st.guard.ok()?;
    let t0 = Instant::now();
    for (n, part) in ids.chunks(256).enumerate() {
        if !ensure_part(st, g, part, levels, lv_of, mip_skip, frame, keep, tm, stop_if_full)? {
            return Ok(false);
        }
        if n % 8 == 7 {
            log(status, format!("{what}: upload {:.0}s | {} of {} tiles | Rust live {} MB | decoded {} + mips {} MB | GPU counted {} MB in {} tiles | {}", t0.elapsed().as_secs_f64(), ((n + 1) * 256).min(ids.len()), ids.len(), crate::mem::live_and_peak().0 >> 20, st.dec_bytes >> 20, st.mip_bytes >> 20, g.gpu_bytes >> 20, g.tile_count(), st.guard.describe()));
        }
    }
    let tu = Instant::now();
    g.wait();
    tm.upload += tu.elapsed().as_secs_f64();
    Ok(true)
}

fn ensure_part(st: &mut Store, g: &mut Gpu, ids: &[u32], levels: &mut HashMap<u32, Vec<u32>>, lv_of: &(dyn Fn(&Decoded, u32) -> Vec<u32> + Sync), mip_skip: bool, frame: u64, keep: &HashSet<u32>, tm: &mut Times, stop_if_full: bool) -> anyhow::Result<bool> {
    st.guard.ok()?;
    // already on the GPU at fine enough levels: nothing to decode
    let todo: Vec<u32> = ids.iter().copied().filter(|d| !levels.get(d).is_some_and(|lv| g.has_at(*d, lv))).collect();
    if todo.is_empty() {
        return Ok(true);
    }
    let t = Instant::now();
    tm.decoded += st.ensure_decoded(&todo, frame);
    tm.decode += t.elapsed().as_secs_f64();
    let new_lv: Vec<(u32, Vec<u32>)> = todo.par_iter().filter(|i| !levels.contains_key(i)).filter_map(|i| Some((*i, lv_of(&st.dec.get(i)?.0, *i)))).collect();
    levels.extend(new_lv);
    let missing: Vec<u32> = todo.iter().copied().filter(|d| levels.contains_key(d) && st.dec.contains_key(d) && !g.has_at(*d, &levels[d])).collect();
    let missing_bytes: u64 = missing.iter().map(|m| gpu_est(&st.dec[m].0, &levels[m])).sum();
    let fits = g.make_room(missing_bytes, keep);
    if stop_if_full && !fits {
        return Ok(false);
    }
    for chunk in missing.chunks(256) {
        st.guard.ok()?;
        g.relieve(keep);
        let tb = Instant::now();
        let built: Vec<(u32, Vec<Option<decode::MipChain>>)> = chunk.par_iter().filter_map(|m| {
            let lv = &levels[m];
            let fine_enough = st.mips.get(m).is_some_and(|c| c.len() == lv.len() && c.iter().zip(lv).all(|(ch, l)| ch.as_ref().is_none_or(|ch| ch.base <= *l)));
            if fine_enough { return None; }
            Some((*m, st.dec[m].0.images.iter().zip(lv).map(|(im, l)| decode::build_chain(&im.bytes, *l)).collect()))
        }).collect();
        tm.build += tb.elapsed().as_secs_f64();
        let tu = Instant::now();
        let mut tmp: HashMap<u32, Vec<Option<decode::MipChain>>> = HashMap::new();
        for (m, c) in built {
            if mip_skip {
                st.mip_bytes += c.iter().flatten().map(|x| x.bytes()).sum::<usize>();
                if let Some(old) = st.mips.insert(m, c) { st.mip_bytes -= old.iter().flatten().map(|x| x.bytes()).sum::<usize>(); }
            } else {
                tmp.insert(m, c);
            }
        }
        for m in chunk {
            let chains = if mip_skip { st.mips.get(m) } else { tmp.get(m) };
            let refs: Vec<Option<&decode::MipChain>> = match chains { Some(c) => c.iter().map(|x| x.as_ref()).collect(), None => vec![None; levels[m].len()] };
            let d = st.dec[m].0.clone();
            g.upload(*m, &d, &refs, &levels[m]);
        }
        g.queue.submit([]);
        tm.upload += tu.elapsed().as_secs_f64();
    }
    tm.uploads += missing.len();
    // this part is on the GPU: its CPU copies may go now if the budget needs the room
    st.trim_to_budget(&HashSet::new());
    Ok(true)
}

pub fn run(job: Job, auth: Auth, status: Status) -> anyhow::Result<()> {
    start_watchdog();
    std::fs::create_dir_all(&job.out_dir).ok();
    *LOG_FILE.lock() = std::fs::File::options().create(true).append(true).open(format!("{}/engine.log", job.out_dir)).ok();
    let guard = Guard::start(job.max_ram_mb);
    let _watch = crate::guard::JobGuard(guard.clone());
    log(&status, format!("memory guard: limit {} MB of {} MB ({})", guard.limit >> 20, guard.total >> 20, guard.describe()));
    let r = run_job(job, auth, &status, guard.clone());
    // everything the job held is dropped by now: hand it back to the OS
    crate::mem::release();
    if let Err(e) = &r {
        log(&status, format!("ERROR: {e}"));
    }
    *LOG_FILE.lock() = None;
    r
}

/// frame PNGs being written; waited for when the job ends, finished or stopped
struct Saves(Vec<std::thread::JoinHandle<()>>);

impl Drop for Saves {
    fn drop(&mut self) {
        for h in self.0.drain(..) {
            let _ = h.join();
        }
    }
}

fn run_job(job: Job, auth: Auth, status: &Status, guard: Arc<Guard>) -> anyhow::Result<()> {
    let status = status.clone();
    let t_job = Instant::now();
    let net = Net::new(resolve_key(auth)?, job.concurrency);
    let root_url = "https://tile.googleapis.com/v1/3dtiles/root.json";
    let root_bytes = net.get_now(root_url)?;
    let root_json: serde_json::Value = serde_json::from_slice(&root_bytes)?;
    net.set_session(net::find_session(&root_json));
    let mut tree = Tree::new()?;
    let root = tree.add_tileset(&serde_json::from_slice(&root_bytes)?, &url::Url::parse(root_url)?, NONE)?;
    let mut st = Store { tree, root, disk: Disk::open()?, dec: HashMap::new(), dec_bytes: 0, loading: 0, failed: 0, retried: 0, index_only: job.index_only, mips: HashMap::new(), mip_bytes: 0, guard, max_loading: (job.concurrency * 2).max(8), ram_budget: job.ram_budget_mb << 20, freed_since_collect: 0 };
    let (dl_tx, dl_rx) = unbounded();
    let (rd_tx, rd_rx) = unbounded();
    let ch = Chans { dl_tx, dl_rx, rd_tx, rd_rx };
    let mut gpu = if job.index_only { None } else { Some(Gpu::new(job.width, job.height, job.gpu_budget_mb << 20)?) };
    if let Some(g) = gpu.as_mut() {
        if g.integrated {
            g.unified = Some(st.guard.clone());
            log(&status, format!("GPU: {} - shares the computer's memory: GPU budget = what the {} MB memory limit leaves, at most {} MB", g.adapter_name, st.guard.limit >> 20, job.gpu_budget_mb));
        } else {
            log(&status, format!("GPU: {}", g.adapter_name));
        }
    }
    // the exact job (camera matrix included), so a run can be repeated pixel for pixel
    std::fs::write(format!("{}/job.json", job.out_dir), serde_json::to_string_pretty(&job).unwrap_or_default()).ok();
    let cam0 = DMat4::from_cols_slice(&job.camera);
    let step = DVec3::from(job.step);
    let cam_at = |t: f64| cam0 * DMat4::from_translation(step * t);
    let full = match job.region { Some([x, y, w, h]) => Rect { x, y, w, h }, None => Rect { x: 0, y: 0, w: job.width, h: job.height } };
    let mut pieces = vec![full];
    let vfov = job.vfov_deg.to_radians();
    let mut summary = Vec::new();
    let mut seen_ever: HashSet<u32> = HashSet::new();
    let mut prev: HashSet<u32> = HashSet::new();
    // per piece: the tiles front-most somewhere last frame (next frame's occluders)
    let mut vis: HashMap<Rect, HashSet<u32>> = HashMap::new();
    // split pieces remember their parent, so four small ones can merge back once they fit
    let mut parent_of: HashMap<Rect, Rect> = HashMap::new();
    let mut saves = Saves(Vec::new());
    for f in 0..job.frames {
        let mut piece_est: HashMap<Rect, u64> = HashMap::new();
        let t_frame = Instant::now();
        let (net0, req0) = (net.bytes.load(Ordering::Relaxed), net.requests.load(Ordering::Relaxed));
        let ends = [cam_at(f as f64), cam_at(f as f64 + job.shutter)];
        let frame = f as u64 + 1;
        for k in st.disk.expire() {
            st.tree.nodes[k as usize].state = State::Unloaded;
            if let Some((d, _)) = st.dec.remove(&k) { st.dec_bytes -= d.ram_bytes; }
        }
        let draw_all = st.settle(&cam_infos(&ends, &full, &job), job.error_target, &net, &ch, &status, &format!("frame {f} settle"))?;
        let t_settle = t_frame.elapsed().as_secs_f64();
        if job.index_only {
            let cur: HashSet<u32> = draw_all.iter().copied().collect();
            let new_vs_prev = cur.difference(&prev).count();
            let never_seen = cur.iter().filter(|i| !seen_ever.contains(i)).count();
            seen_ever.extend(cur.iter().copied());
            let s = format!("INDEX FRAME {f}: {:.1}s | tiles {} | new vs prev frame {} | never seen before {} | index net {} MB / {} req | nodes {}",
                t_settle, cur.len(), new_vs_prev, never_seen,
                (net.bytes.load(Ordering::Relaxed) - net0) >> 20, net.requests.load(Ordering::Relaxed) - req0, st.tree.nodes.len());
            prev = cur;
            log(&status, s.clone());
            summary.push(s);
            continue;
        }
        let g = gpu.as_mut().unwrap();
        let mut tm = Times::default();
        let subs: Vec<DMat4> = (0..job.samples).map(|s| cam_at(f as f64 + job.shutter * (s as f64 + 0.5) / job.samples as f64)).collect();
        if g.compact_if_drifted() {
            log(&status, format!("frame {f}: GPU memory had drifted, dropped all tiles to start clean (now {} MB real)", g.vram_mb().0));
        }
        g.begin_frame(subs[0].w_axis.truncate());
        // texture level each image needs this frame: the GPU samples level log2(texels per pixel);
        // keep one finer level for trilinear blending and density spread
        let positions: Vec<DVec3> = subs.iter().map(|c| c.w_axis.truncate()).collect();
        let tv = (vfov * 0.5).tan();
        let th = tv * job.width as f64 / job.height as f64;
        let cos2 = 1.0 / (1.0 + tv * tv + th * th);
        let px_angle = 2.0 * tv / job.height as f64 * cos2;
        let mip_skip = job.mip_skip;
        let up = ends[0].w_axis.truncate().normalize();
        let east = DVec3::Z.cross(up).normalize();
        let light = up + east * 0.6;
        let mut levels: HashMap<u32, Vec<u32>> = HashMap::new();
        let (mut n_cand, mut n_occl, mut n_draw, mut n_vis, mut iters) = (0usize, 0usize, 0usize, 0usize, 0usize);
        let mut i = 0;
        while i < pieces.len() {
            let p = pieces[i];
            if g.relieve(&HashSet::new()) {
                log(&status, format!("frame {f} piece {}/{}: GPU memory past 85% of what Windows allows, dropped all tiles ({} MB real now)", i + 1, pieces.len(), g.vram_mb().0));
            }
            let (pw, ph) = (p.w + 2 * MARGIN, p.h + 2 * MARGIN);
            let cand = st.settle(&cam_infos(&ends, &p, &job), job.error_target, &net, &ch, &status, &format!("frame {f} piece {}/{}", i + 1, pieces.len()))?;
            let vps: Vec<DMat4> = subs.iter().enumerate().map(|(s, c)| gpu::sample_vp(&p, job.width, job.height, vfov, c, s)).collect();
            let obbs: HashMap<u32, tileset::Obb> = cand.iter().map(|c| (*c, st.tree.nodes[*c as usize].obb())).collect();
            let lv_of = |d: &Decoded, id: u32| -> Vec<u32> {
                let obb = &obbs[&id];
                let dist = positions.iter().map(|p| obb.distance_to(*p)).fold(f64::INFINITY, f64::min);
                d.images.iter().map(|im| {
                    if !mip_skip || !im.texel_m.is_finite() || dist <= 0.0 { return 0; }
                    let r = dist * px_angle / im.texel_m;
                    if r < 4.0 { return 0; }
                    ((r.log2().floor() as i64 - 1).max(0) as u32).min(decode::mip_count(im.w, im.h) - 1)
                }).collect()
            };
            let nearest = |ids: &[u32], k: usize| -> Vec<u32> {
                let mut v: Vec<(f64, u32)> = ids.par_iter().map(|c| (obbs[c].distance_to(positions[0]), *c)).collect();
                v.sort_unstable_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
                v.into_iter().take(k).map(|x| x.1).collect()
            };
            let splittable = p.w > 64 && p.h > 64;
            // this piece's visible set, handed to its quarters if it has to split (saves their probes)
            let mut inherit: Vec<u32> = Vec::new();
            let mut draw: Vec<u32>;
            let mut est: u64;
            if !job.cull {
                draw = cand.clone();
                st.ensure_decoded(&draw, frame);
                let new_lv: Vec<(u32, Vec<u32>)> = draw.par_iter().filter(|i| !levels.contains_key(i)).filter_map(|i| Some((*i, lv_of(&st.dec.get(i)?.0, *i)))).collect();
                levels.extend(new_lv);
                est = draw.iter().map(|d| st.est(*d, &levels)).sum();
            } else {
                let cset: HashSet<u32> = cand.iter().copied().collect();
                let occl: Vec<u32> = match vis.get(&p) {
                    Some(v) if !v.is_empty() => v.iter().copied().filter(|c| cset.contains(c)).collect(),
                    _ => {
                        // no visible set yet: probe one sub-frame front to back in batches that fit,
                        // skipping what the batches so far already hide; what's front-most at the end
                        // is exactly what that sub-frame sees
                        let tp = Instant::now();
                        let order = nearest(&cand, cand.len());
                        g.probe_clear(&p);
                        let mut hz: Option<Hiz> = None;
                        let (mut k, mut drawn, mut batches) = (0usize, 0usize, 0usize);
                        // A batch is sized by its real decoded geometry, 256 tiles at a time, each group
                        // uploaded and its CPU copy freed at once. (Mac runs 2 and 3, 2026-12-10/11: sized
                        // by download size x2, the last batches held ~30k and ~110k Draco tiles decoded at
                        // once - decoded meshes are many times their download - and took the process
                        // from 2.1 to 14.5 GB.)
                        let cap = g.limit() / 3;
                        while k < order.len() {
                            st.guard.ok()?;
                            let mut batch = Vec::new();
                            let mut bytes = 0u64;
                            while k < order.len() && bytes < cap {
                                let mut group = Vec::with_capacity(256);
                                while k < order.len() && group.len() < 256 {
                                    let t = order[k];
                                    k += 1;
                                    if let Some(h) = &hz {
                                        if hidden(&obbs[&t], &vps[..1], std::slice::from_ref(h), pw, ph) { continue; }
                                    }
                                    group.push(t);
                                }
                                if group.is_empty() { break; }
                                st.guard.ok()?;
                                g.relieve(&HashSet::new());
                                st.ensure_decoded(&group, frame);
                                for t in &group {
                                    if let Some((d, _)) = st.dec.remove(t) {
                                        st.dec_bytes -= d.ram_bytes;
                                        bytes += d.prims.iter().map(|p| (p.vertices.len() + p.indices.len() * 4) as u64).sum::<u64>();
                                        let none = vec![None; d.images.len()];
                                        g.upload(*t, &d, &none, &vec![u32::MAX; d.images.len()]);
                                    }
                                }
                                batch.extend(group);
                            }
                            if batch.is_empty() { break; }
                            g.probe_draw(&p, &batch, &vps[0]);
                            hz = Some(Hiz::build(g.probe_depth(&p), pw, ph));
                            for t in &batch {
                                g.drop_tile(*t);
                            }
                            g.flush();
                            drawn += batch.len();
                            batches += 1;
                            log(&status, format!("frame {f} piece {}/{}: probe {:.0}s | {} of {} tiles looked at, {} drawn, {} batches | Rust live {} MB | malloc in use {} MB | GPU counted {} MB in {} tiles | {} | {}", i + 1, pieces.len(), tp.elapsed().as_secs_f64(), k, order.len(), drawn, batches, crate::mem::live_and_peak().0 >> 20, crate::mem::heap().1 >> 20, g.gpu_bytes >> 20, g.tile_count(), g.resource_report(), st.guard.describe()));
                        }
                        let v: Vec<u32> = g.probe_ids(&p).into_iter().filter(|c| cset.contains(c)).collect();
                        tm.cull += tp.elapsed().as_secs_f64();
                        log(&status, format!("frame {f} piece {}/{}: probe done {:.1}s, {} tiles visible", i + 1, pieces.len(), tp.elapsed().as_secs_f64(), v.len()));
                        v
                    }
                };
                let keep: HashSet<u32> = occl.iter().copied().collect();
                if !ensure_on_gpu(&mut st, g, &occl, &mut levels, &lv_of, job.mip_skip, frame, &keep, &mut tm, splittable, &status, &format!("frame {f} piece {}/{}", i + 1, pieces.len()))? {
                    log(&status, format!("frame {f} piece {}/{}: {} occluders do not fit the GPU budget ({} MB), splitting", i + 1, pieces.len(), occl.len(), g.limit() >> 20));
                    split_piece(&mut pieces, i, &mut vis, &mut parent_of, &occl);
                    continue;
                }
                inherit = occl.clone();
                let tc = Instant::now();
                let mut hiz: Vec<Hiz> = Vec::with_capacity(vps.len());
                g.depth_samples(&p, &occl, &vps, |_, d| hiz.push(Hiz::build(d, pw, ph)));
                let survivors: Vec<u32> = cand.par_iter().copied().filter(|c| !keep.contains(c) && !hidden(&obbs[c], &vps, &hiz, pw, ph)).collect();
                tm.cull += tc.elapsed().as_secs_f64();
                draw = occl.iter().copied().chain(survivors.iter().copied()).collect();
                est = draw.iter().map(|d| st.est(*d, &levels)).sum();
                n_occl += occl.len();
                iters += 1;
                log(&status, format!("frame {f} piece {}/{}: {} candidates -> {} occluders + {} not hidden = {} to draw (~{} MB)", i + 1, pieces.len(), cand.len(), occl.len(), survivors.len(), draw.len(), est >> 20));
            }
            if est > g.limit() && splittable {
                split_piece(&mut pieces, i, &mut vis, &mut parent_of, &inherit);
                continue;
            }
            piece_est.insert(p, est);
            let keep: HashSet<u32> = draw.iter().copied().collect();
            if !ensure_on_gpu(&mut st, g, &draw, &mut levels, &lv_of, job.mip_skip, frame, &keep, &mut tm, splittable, &status, &format!("frame {f} piece {}/{}", i + 1, pieces.len()))? {
                log(&status, format!("frame {f} piece {}/{}: {} tiles to draw do not fit the GPU budget ({} MB), splitting", i + 1, pieces.len(), draw.len(), g.limit() >> 20));
                piece_est.remove(&p);
                split_piece(&mut pieces, i, &mut vis, &mut parent_of, &inherit);
                continue;
            }
            let t = Instant::now();
            let ids = [0, vps.len() - 1];
            let seen = g.render_piece(&p, &draw, &vps, light, &ids);
            g.wait();
            tm.render += t.elapsed().as_secs_f64();
            n_cand += cand.len();
            n_draw += draw.len();
            n_vis += seen.len();
            vis.insert(p, seen);
            {
                let vis_ids: usize = vis.values().map(|v| v.len()).sum();
                let (heap_c, heap_u) = crate::mem::heap();
                log(&status, format!("frame {f} piece {}/{} rendered | Rust live {} MB | malloc in use {} MB of {} MB | decoded {} + mips {} MB | GPU counted {} MB in {} tiles, real {} MB of {} MB allowed, resets {} | vis sets {} ids in {} | levels {} | {} | {}", i, pieces.len(), crate::mem::live_and_peak().0 >> 20, heap_u >> 20, heap_c >> 20, st.dec_bytes >> 20, st.mip_bytes >> 20, g.gpu_bytes >> 20, g.tile_count(), g.vram_mb().0, g.vram_mb().1, g.compactions, vis_ids, vis.len(), levels.len(), g.resource_report(), st.guard.describe()));
            }
            i += 1;
        }
        // merge back: four pieces of one parent whose tiles together fit well within the limit
        // (their visible sets together are the parent's occluders next frame)
        let limit = g.limit();
        loop {
            let mut merged = false;
            let parents: Vec<Rect> = pieces.iter().filter_map(|p| parent_of.get(p).copied()).collect::<HashSet<_>>().into_iter().collect();
            for par in parents {
                let kids = split(&par);
                if !kids.iter().all(|k| pieces.contains(k) && piece_est.contains_key(k)) { continue; }
                let total: u64 = kids.iter().map(|k| piece_est[k]).sum();
                if total as f64 > limit as f64 * 0.7 { continue; }
                let mut v = HashSet::new();
                for k in &kids {
                    if let Some(s) = vis.remove(k) { v.extend(s); }
                    piece_est.remove(k);
                }
                let at = pieces.iter().position(|p| *p == kids[0]).unwrap();
                pieces.retain(|p| !kids.contains(p));
                pieces.insert(at.min(pieces.len()), par);
                vis.insert(par, v);
                piece_est.insert(par, total);
                merged = true;
            }
            if !merged { break; }
        }
        let rgba = g.read_frame();
        let (w, h, path) = (job.width, job.height, format!("{}/frame_{:04}.png", job.out_dir, f));
        // written in the background; joined before the job ends (the job runs in its own process
        // now, which exits right after DONE - Mac run 9 lost frame_0011.png half written)
        saves.0.retain(|h| !h.is_finished());
        saves.0.push(std::thread::spawn(move || {
            if let Err(e) = image::save_buffer(&path, &rgba, w, h, image::ColorType::Rgba8) {
                eprintln!("could not save {path}: {e}");
            }
        }));
        let s = format!(
            "FRAME {f}: total {:.1}s | settle {:.1}s (net {} MB / {} req) | tiles {} -> drawn {} (occluders {}, visible {}, cull passes {}) | decode {:.1}s ({} tiles) | cull {:.1}s | textures {:.1}s | upload {:.1}s ({} tiles) | render {:.1}s | pieces {} | GPU {} MB | RAM decoded {} MB + mips {} MB | disk {} MB | failed {} (retried {}) | index {} nodes, {} MB RAM + {} MB URLs on disk | VRAM real {} MB of {} MB allowed, tile limit now {} MB, out-of-memory retries {}, clean restarts {}",
            t_frame.elapsed().as_secs_f64(), t_settle,
            (net.bytes.load(Ordering::Relaxed) - net0) >> 20, net.requests.load(Ordering::Relaxed) - req0,
            n_cand, n_draw, n_occl, n_vis, iters, tm.decode, tm.decoded, tm.cull, tm.build, tm.upload, tm.uploads, tm.render, pieces.len(), g.gpu_bytes >> 20, st.dec_bytes >> 20, st.mip_bytes >> 20, st.disk.len >> 20, st.failed, st.retried, st.tree.footprint().0, st.tree.footprint().1 >> 20, st.tree.footprint().2 >> 20, g.vram_mb().0, g.vram_mb().1, g.limit() >> 20, g.oom_retries, g.compactions
        );
        {
            let (live, peak) = crate::mem::live_and_peak();
            let (private, ws, peak_ws) = crate::mem::process();
            let (hc, hu) = crate::mem::heap();
            let vis_n: usize = vis.values().map(|v| v.len()).sum();
            log(&status, format!("RAM {f}: process private {} MB, working set {} MB (peak {}) | Rust live {} MB (peak this frame {}) | process heap committed {} MB, in use {} MB | GPU driver system memory {} MB | ours: decoded {} + mips {} + index {} MB | disk map {} tiles, visible sets {} ids, levels {}, seen {}",
                private >> 20, ws >> 20, peak_ws >> 20, live >> 20, peak >> 20, hc >> 20, hu >> 20, g.shared_mb(), st.dec_bytes >> 20, st.mip_bytes >> 20, st.tree.footprint().1 >> 20, st.disk.at.len(), vis_n, st.mips.len(), seen_ever.len()));
        }
        log(&status, s.clone());
        summary.push(s);
        log(&status, format!("frame {f}: {}", st.guard.describe()));
        if st.guard.level() == crate::guard::Level::Hold {
            let before = st.dec_bytes + st.mip_bytes;
            st.ease();
            log(&status, format!("frame {f}: memory high, RAM cache trimmed {} -> {} MB (cache limit now {} MB)", before >> 20, (st.dec_bytes + st.mip_bytes) >> 20, st.ram_budget >> 20));
        }
        // RAM budget: drop decoded tiles this frame didn't use, oldest first
        // (decoded tiles and their mip chains together)
        if (st.dec_bytes + st.mip_bytes) as u64 > st.ram_budget {
            let mut v: Vec<(u64, u32)> = st.dec.iter().map(|(k, (_, f))| (*f, *k)).collect();
            v.extend(st.mips.keys().filter(|k| !st.dec.contains_key(k)).map(|k| (0, *k)));
            v.sort_unstable();
            for (used, k) in v {
                if (st.dec_bytes + st.mip_bytes) as u64 <= st.ram_budget || used >= frame { break; }
                if let Some((d, _)) = st.dec.remove(&k) { st.dec_bytes -= d.ram_bytes; }
                if let Some(c) = st.mips.remove(&k) { st.mip_bytes -= c.iter().flatten().map(|x| x.bytes()).sum::<usize>(); }
            }
            st.freed_since_collect = 512 << 20;
            st.collect_if_due();
        }
    }
    drop(saves);
    log(&status, format!("DONE in {:.1}s\n{}", t_job.elapsed().as_secs_f64(), summary.join("\n")));
    // tear down off the job thread (and say which part is slow)
    std::thread::spawn(move || {
        let t = Instant::now();
        drop(st);
        println!("teardown: store {:.1}s", t.elapsed().as_secs_f64());
        drop(ch);
        drop(gpu);
        println!("teardown: gpu {:.1}s", t.elapsed().as_secs_f64());
        drop(net);
        println!("teardown: net {:.1}s", t.elapsed().as_secs_f64());
        crate::mem::release();
    });
    Ok(())
}
