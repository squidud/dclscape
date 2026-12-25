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
    /// the lens of every sub-frame: [vertical field of view (degrees), shift x, shift y]; without it
    /// `vfov_deg` holds for the whole shot (zooms and focus breathing were lost, 2026-12-23)
    #[serde(default)]
    pub lenses: Option<Vec<Vec<[f64; 3]>>>,
    pub width: u32,
    pub height: u32,
    pub error_target: f64,
    pub frames: u32,
    /// start at this frame (a job that crashed carries on where it stopped)
    #[serde(default)]
    pub first: u32,
    /// camera-local metres per frame
    pub step: [f64; 3],
    /// a recorded camera path instead of camera + step: one camera-to-tileset matrix per frame
    /// time, frames + 1 of them (the last closes the final frame's shutter); in between,
    /// position is interpolated linearly and rotation spherically
    #[serde(default)]
    pub cameras: Option<Vec<Vec<f64>>>,
    /// the camera of every sub-frame, recorded from the app (frames x samples column-major
    /// matrices): motion blur follows the app's own path (shake included) instead of
    /// interpolating between frames. Overrides `cameras` for the frames it covers.
    #[serde(default)]
    pub sub_cameras: Option<Vec<Vec<Vec<f64>>>>,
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
    /// lighting per frame, recorded from the app (frames entries; the last is reused past the end).
    /// None = albedo only (no lighting, no sky)
    #[serde(default)]
    pub atmosphere: Option<Vec<AtmosJob>>,    /// also save each frame's linear radiance (frame_NNNN.rgba16f, RGBA half floats)
    #[serde(default)]
    pub hdr: bool,
    /// also save each frame's distance map for the app's labels and outlines (annotations.ts
    /// draws them over the frame and hides lines behind the scene with it): [w, h] (the app's
    /// export uses half size), written as frame_NNNN.depth, w x h little-endian f32, row 0 at
    /// the bottom, metres along the view axis, 1e9 for sky
    #[serde(default)]
    pub label_depth: Option<[u32; 2]>,
    /// write the camera's half-float output (frame_NNNN.f16: RGBA half floats, rows top-down;
    /// log or scene-linear, set by the frame's camera look) instead of the PNG
    #[serde(default)]
    pub encoded_hdr: bool,
    /// the camera body per frame, recorded from the app (frames entries; the last is reused).
    /// None = plain linear output, clipped
    #[serde(default)]
    pub camera_look: Option<Vec<CameraJob>>,
    #[serde(default)]
    pub glare_assets: Option<GlareAssetsJob>,
    /// the app's city-light maps (street light rgba16f, bridges rgba8, ground grid rgba32f; rows bottom-up)
    #[serde(default)]
    pub city_maps: Option<CityMapsJob>,
    /// takram's stars.bin (the app's public/assets/atmosphere/stars.bin)
    #[serde(default)]
    pub stars_file: Option<String>,
    /// the app's rain / snow particle seeds (f32 x 4 x 60000; none = the engine's own)
    #[serde(default)]
    pub precip_seeds: Option<String>,
    /// the app's traffic records (traffic.rs)
    #[serde(default)]
    pub traffic: Option<crate::traffic::TrafficJob>,
    /// the app's public/assets folder: clouds/local_weather.png, turbulence.png, shape.bin,
    /// shape_detail.bin and core/stbn.bin (clouds are drawn only when this is given)
    #[serde(default)]
    pub cloud_assets: Option<String>,
    /// windows found by the app's model, and what they mirror (test, dev builds of the app only)
    #[serde(default)]
    pub glass: Option<crate::glass::GlassJob>,
}

/// live water (the app's WaterEffect.sync inputs that the engine can't derive itself)
#[derive(Deserialize, serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct WaterJob {
    /// 1 on (liveWater), 0 off
    pub strength: f64,
    /// wave clock (s): timeline time x waveSpeed
    pub time: f64,
    /// project values: wind 0..1, waveHeight, waveDir (deg, compass, toward), waterReflect
    pub wind: f64,
    pub wave_height: f64,
    pub wave_dir_deg: f64,
    pub reflect: f64,
    /// direct sun irradiance (the app's scene units, before pre-exposure)
    pub sun_e: [f64; 3],
    /// sea nearby: unmapped open water is ocean
    #[serde(default)]
    pub ocean: bool,
    /// building glass reflectivity (glassReflect): 0 none, 1 physical, 2 mirror
    #[serde(default = "one")]
    pub glass: f64,
    /// user scales: sun glint, brightness of what is mirrored, sheen of the distant buildings
    #[serde(default = "ones3")]
    pub glass_mix: [f64; 3],
    /// the panorama the panes mirror, dimmed by fog, rain and cloud (the app's glassGain)
    #[serde(default = "one")]
    pub glass_gain: f64,
}
fn ones3() -> [f64; 3] { [1.0; 3] }

/// the app's aerial perspective values for one frame (AerialPerspectiveEffect uniforms)
#[derive(Deserialize, serde::Serialize, Clone)]
pub struct AtmosJob {
    /// sun direction, ECEF
    pub sun: [f64; 3],
    #[serde(default)]
    pub water: Option<WaterJob>,
    /// volumetric clouds this frame (the clouds material's uniforms)
    #[serde(default)]
    pub clouds: Option<crate::clouds::CloudsJob>,
    /// the app hides the disc once the sun has set below the camera's horizon
    #[serde(default = "yes")]
    pub sun_disc: bool,
    #[serde(default)]
    pub moon: Option<[f64; 3]>,
    #[serde(default = "moon_r")]
    pub moon_radius: f64,
    #[serde(default = "one")]
    pub lunar_scale: f64,
    /// metres (takram altitudeCorrection)
    pub alt_corr: [f64; 3],
    #[serde(default)]
    pub geo_err: f64,
    #[serde(default = "albedo_scale")]
    pub albedo_scale: f64,
    /// the app's runtime.preExposure (radiance gain right after lighting, keeps half floats in range)
    #[serde(default = "one")]
    pub pre_exposure: f64,
    /// the app's CityLightsEffect uniforms (none = no city lights)
    #[serde(default)]
    pub city: Option<CityJob>,
    /// the app's star field this frame: catalogue -> tileset rotation, column-major 3x3 (none = stars off)
    #[serde(default)]
    pub stars: Option<[f64; 9]>,
    /// the app's sun-shadow cascades this frame (none = off)
    #[serde(default)]
    pub shadow: Option<ShadowJob>,
    /// lightning (the app's LightningPass params)
    #[serde(default)]
    pub lightning: Option<crate::lightning::LightningJob>,
    /// rain / falling snow (the app's PrecipPass params)
    #[serde(default)]
    pub precip: Option<crate::precip::PrecipJob>,
    /// fallen snow (the app's values.snowCover, 0 none .. 1 deep)
    #[serde(default)]
    pub snow: f64,
    /// light thrown back by the ground: strength, share of it the sun reaches (Effects.tsx bounceOf)
    #[serde(default)]
    pub bounce: [f64; 2],
}

#[derive(Deserialize, serde::Serialize, Clone)]
pub struct ShadowJob {
    /// tileset frame -> sun camera view, column-major 4x4, near and far cascade
    pub view0: Vec<f64>,
    pub view1: Vec<f64>,
    pub radius: [f64; 2],
    /// each sun camera's far plane (its near is 1 m)
    pub far: [f64; 2],
    /// how far each map's wanted centre is from its own (near xy, far xy, in map widths): the hand-over follows it
    #[serde(default)]
    pub shift: [f64; 4],
    pub on: f64,
}

#[derive(Deserialize, serde::Serialize, Clone)]
pub struct CityMapsJob {
    pub light: AssetFile,
    pub bridge: AssetFile,
    pub ground: AssetFile,
    /// mapped water by kind (rgba8: any, river, still, harbour)
    #[serde(default)]
    pub water: Option<AssetFile>,
    /// mapped roads (rgba8, r), for the snow: plowed roads
    #[serde(default)]
    pub road: Option<AssetFile>,
}

#[derive(Deserialize, serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CityJob {
    /// street-map ENU frame -> tileset frame, column-major 4x4
    pub enu_to_tiles: Vec<f64>,
    pub has_map: bool,
    pub strength: f64,
    pub cd_units: f64,
    pub urban: f64,
    pub urban_far: f64,
    pub street_on: f64,
    pub occupancy: f64,
    pub beta: f64,
    pub sky_glow: f64,
    pub pat_off: [f64; 2],
    pub minor_radius: f64,
    pub map_half: f64,
    /// height of the mapped water in the map's frame, and half its range (0: unknown)
    pub water_z: [f64; 2],
    pub ground_z: f64,
    pub ground_on: bool,
    pub glow_color: [f64; 3],
    pub fill_color: [f64; 3],
}

/// the app's CameraPass params for one frame (CameraPassParams)
#[derive(Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CameraJob {
    pub exposure: f64,
    pub wb_gains: [f64; 3],
    #[serde(default)] pub distortion: f64,
    #[serde(default)] pub mumps: f64,
    /// the scene is rendered this much wider than the frame for the lens model (app lensFill)
    #[serde(default = "one")] pub lens_fill: f64,
    #[serde(default)] pub ca: f64,
    #[serde(default)] pub vignette: f64,
    #[serde(default)] pub lens_contrast: f64,
    #[serde(default)] pub halation: f64,
    #[serde(default)] pub diff_blur: f64,
    #[serde(default)] pub rs_skew: [f64; 2],
    #[serde(default)] pub mode: u32,
    #[serde(default = "one_u")] pub curve: u32,
    #[serde(default)] pub transform: u32,
    /// a real camera's own colour (app looks.ts packLook, 72 numbers), for transform 3
    #[serde(default)] pub look: Vec<f32>,
    /// three Matrix3.elements (column-major)
    #[serde(default = "ident3")] pub gamut: [f64; 9],
    #[serde(default)] pub grain: f64,
    #[serde(default)] pub sharpen: f64,
    #[serde(default = "dr13")] pub dynamic_range: f64,
    #[serde(default)] pub medium: u32,
    #[serde(default)] pub time: f64,
    /// the app's DofParams (None or enabled false = no lens blur)
    #[serde(default)] pub dof: Option<DofJob>,
    /// the app's GlareParams (None = no glare pass)
    #[serde(default)] pub glare: Option<GlareJob>,
    /// a consumer camera's own processing (None = off)
    #[serde(default)] pub codec: Option<CodecJob>,
}

/// in-camera codec (bodies.ts codec): compression, noise reduction, oversharpening, 4:2:0 chroma, punch
#[derive(Deserialize, serde::Serialize, Clone, Copy, Debug)]
pub struct CodecJob {
    #[serde(default)] pub comp: f64,
    #[serde(default)] pub nr: f64,
    #[serde(default)] pub sharp: f64,
    #[serde(default)] pub c420: f64,
    #[serde(default)] pub punch: f64,
}

#[derive(Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GlareJob {
    #[serde(default = "yes")] pub enabled: bool,
    pub exposure: f64,
    /// index into glare_assets.psfs
    #[serde(default)] pub psf: Option<usize>,
    #[serde(default)] pub psf_density: f64,
    #[serde(default)] pub glare: f64,
    #[serde(default)] pub sprite_full: f64,
    #[serde(default = "one")] pub squeeze: f64,
    #[serde(default)] pub ghost_count: f64,
    #[serde(default)] pub ghost_gain: f64,
    #[serde(default)] pub ghost_tints: Vec<[f64; 3]>,
    #[serde(default)] pub blades: f64,
    #[serde(default)] pub blade_curve: f64,
    #[serde(default)] pub streak: f64,
    #[serde(default)] pub streak_length: f64,
    #[serde(default)] pub streak_color: [f64; 3],
    #[serde(default)] pub halo: f64,
    #[serde(default)] pub dirt: bool,
    #[serde(default)] pub dirt_amount: f64,
    #[serde(default)] pub drops: bool,
    #[serde(default)] pub rain_drops: bool,
    #[serde(default)] pub drop_time: f64,
    #[serde(default)] pub drop_density: f64,
    #[serde(default)] pub dirt_blur: f64,
    #[serde(default)] pub sun_uv: [f64; 2],
    #[serde(default)] pub sun_amt: f64,
    #[serde(default)] pub sun_tint: [f64; 3],
    #[serde(default)] pub veil: f64,
    #[serde(default)] pub veil_tint: [f64; 3],
    #[serde(default)] pub sun_veil: f64,
    #[serde(default)] pub sun_ghost: [f64; 3],
    #[serde(default)] pub dispersion: f64,
    #[serde(default)] pub sun_radius: f64,
    #[serde(default = "one")] pub sun_vis: f64,
}

/// lens textures the app made (lib/optics.ts), as raw files
#[derive(Deserialize, serde::Serialize, Clone, Default)]
pub struct GlareAssetsJob {
    /// RGBA half floats, rows bottom-up, size x size
    #[serde(default)] pub psfs: Vec<AssetFile>,
    /// RGBA8 sRGB, rows top-down
    #[serde(default)] pub dirt: Option<AssetFile>,
    /// RGBA8 linear, rows bottom-up
    #[serde(default)] pub drops: Option<AssetFile>,
}

#[derive(Deserialize, serde::Serialize, Clone)]
pub struct AssetFile {
    pub file: String,
    pub w: u32,
    pub h: u32,
}

#[derive(Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DofJob {
    #[serde(default = "yes")] pub enabled: bool,
    pub focal_mm: f64,
    pub f_number: f64,
    pub focus_m: f64,
    pub sensor_w_mm: f64,
    /// 1/e0, 1/e5, e8, e9 of the app's projection matrix
    pub tilt_shift: [f64; 4],
    #[serde(default)] pub tilt: f64,
    #[serde(default)] pub tilt_axis: f64,
    pub blades: f64,
    pub blade_curve: f64,
    pub blade_rotation: f64,
    #[serde(default = "one")] pub squeeze: f64,
    #[serde(default)] pub ana_bend: f64,
    #[serde(default)] pub cat_eye: f64,
    #[serde(default)] pub bokeh_edge: f64,
    #[serde(default)] pub onion: f64,
    #[serde(default)] pub edge_soft: f64,
    #[serde(default)] pub fringe: f64,
    pub highlight_threshold: f64,
    /// gather samples (the app's export spreads ~384 over the sub-frames; one pass here)
    #[serde(default = "dof_samples")] pub quality: u32,
}

pub fn glare_frame(g: &GlareJob) -> crate::glare::GlareFrame {
    crate::glare::GlareFrame {
        enabled: g.enabled, exposure: g.exposure, psf: g.psf, psf_density: g.psf_density, glare: g.glare, sprite_full: g.sprite_full,
        squeeze: g.squeeze, ghost_count: g.ghost_count, ghost_gain: g.ghost_gain, ghost_tints: g.ghost_tints.clone(), blades: g.blades,
        blade_curve: g.blade_curve, streak: g.streak, streak_length: g.streak_length, streak_color: g.streak_color, halo: g.halo,
        dirt: g.dirt, dirt_amount: g.dirt_amount, drops: g.drops, rain_drops: g.rain_drops, drop_time: g.drop_time,
        drop_density: g.drop_density, dirt_blur: g.dirt_blur, sun_uv: g.sun_uv, sun_amt: g.sun_amt, sun_tint: g.sun_tint, veil: g.veil,
        veil_tint: g.veil_tint, sun_veil: g.sun_veil, sun_ghost: g.sun_ghost, dispersion: g.dispersion, sun_radius: g.sun_radius, sun_vis: g.sun_vis,
    }
}

fn dof_samples() -> u32 {
    384
}

fn one_u() -> u32 {
    1
}
fn ident3() -> [f64; 9] {
    [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]
}
fn dr13() -> f64 {
    13.0
}

fn moon_r() -> f64 {
    0.0045
}
fn one() -> f64 {
    1.0
}
fn albedo_scale() -> f64 {
    2.0 / std::f64::consts::PI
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
    let tex: u64 = d.images.iter().zip(lv).map(|(im, l)| gpu::texture_room(((im.w >> l).max(1) as u64) * ((im.h >> l).max(1) as u64) * 4 * 4 / 3)).sum();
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

/// The map stopped giving out tiles. Google ends a session after some hours; tiles kept longer than it allows
/// are dropped then, and none came back: a 5 h render lost its nearest ground at 4 h (2026-12-25). A new job
/// process starts with a new session at the same frame (run_child).
#[derive(Debug)]
pub struct MapLost(String);
impl std::fmt::Display for MapLost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.0) }
}
impl std::error::Error for MapLost {}

/// Is the session over? One refusal says so once Google's guaranteed three hours are nearly up; before that, a
/// tile may just be missing, and only a long row of refusals does.
fn session_over(refused: usize, age: std::time::Duration) -> bool {
    refused >= 50 || (refused > 0 && age.as_secs() >= 9000)
}

struct Store {
    /// when the map session began, and the tiles refused since the last one that came
    born: Instant,
    refused: usize,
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
    /// shapes of the tiles that only cast shadows, with the frame they were last used: a low sun
    /// needs tens of thousands, and unpacking them all again took most of each frame
    shapes: HashMap<u32, (Arc<decode::Shape>, u64)>,
    shape_bytes: usize,
    guard: Arc<Guard>,
    /// most downloads and tileset parses under way at once
    max_loading: usize,
    /// Job.ram_budget_mb in bytes: decoded tiles + mip chains, held to it within a frame too
    ram_budget: u64,
    /// cache bytes freed since the allocator last gave memory back (see collect_if_due)
    freed_since_collect: usize,
}

pub type Status = Arc<Mutex<String>>;

/// write a whole file under a temporary name, then rename it (the app reads frames while the job runs)
fn save_whole(p: &str, b: &[u8]) {
    let tmp = format!("{p}.part");
    if let Err(e) = std::fs::write(&tmp, b).and_then(|_| std::fs::rename(&tmp, p)) { eprintln!("could not save {p}: {e}"); }
}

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

thread_local! {
    /// what this thread is working on, while a crash in it only costs that one thing (see `spared`)
    static SPARED: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// Say why the job crashed, in its log and in the app. The app starts the engine without a console,
/// so a panic's own message was lost: a 1200-frame render ended at frame 304 with "exit code: 101"
/// and nothing else (PC 2026-12-24).
pub fn report_crashes() {
    std::panic::set_hook(Box::new(|info| {
        let what = info.payload().downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| info.payload().downcast_ref::<String>().cloned()).unwrap_or_else(|| "unknown".into());
        // file name only: the full path is the builder's own folder
        let at = info.location().map(|l| format!("{}:{}", l.file().rsplit(['/', '\\']).next().unwrap_or(""), l.line())).unwrap_or_default();
        let what: String = what.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(400).collect();
        match SPARED.with(|s| s.borrow().clone()) {
            Some(name) => note(&format!("{name} could not be read and was left out: {what} ({at})")),
            None => fatal(&format!("the engine crashed: {what} ({at})")),
        }
    }));
}

/// a line in the job's log only
fn note(s: &str) {
    if let Some(f) = LOG_FILE.lock().as_mut() {
        use std::io::Write;
        let _ = writeln!(f, "{s}");
    }
}

/// run `f`; a crash in it is logged and gives None instead of ending the job
pub fn spared<T>(name: String, f: impl FnOnce() -> T) -> Option<T> {
    SPARED.with(|s| *s.borrow_mut() = Some(name));
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok();
    SPARED.with(|s| *s.borrow_mut() = None);
    r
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

fn cam_infos(cams: &[DMat4], lenses: &[gpu::Lens; 2], piece: &Rect, job: &Job) -> Vec<CamInfo> {
    cams.iter().zip(lenses).map(|(c, l)| {
        let proj = gpu::projection(*l, job.width as f64 / job.height as f64, 0.5);
        let sse_den = 2.0 * (l.vfov * 0.5).tan() / job.height as f64;
        let vp = gpu::crop(piece, job.width, job.height, (0.0, 0.0)) * proj * c.inverse();
        CamInfo { position: c.w_axis.truncate(), sse_den, planes: tileset::frustum_planes(&vp), ortho_px: 0.0, enough: 0.0 }
    }).collect()
}

/// The app's two sun-shadow maps: each cascade's tiles chosen for its own ortho camera at 1/256
/// of its width, but where the picture's own cameras look, the picture's tiles, down to the app's
/// limits (SunShadows.ts update): a finer (or coarser) version of the drawn tile can lie a metre above
/// it (water does), and shaded it as a dark square. Drawn depth-only in batches; tiles not
/// already on the GPU are drawn from their shapes alone, kept in RAM between frames.
fn render_shadows(st: &mut Store, g: &mut Gpu, sh: &gpu::ShadowFrame, view: &dyn Fn(f64) -> Vec<CamInfo>, job: &Job, net: &Net, ch: &Chans, status: &Status, frame: u64, f: u32) -> anyhow::Result<(usize, usize)> {
    let mut counts = (0usize, 0usize);
    for k in 0..2 {
        let vp = sh.vp(k);
        let pos = sh.view[k].inverse().w_axis.truncate();
        let planes = tileset::frustum_planes(&vp);
        let mut cams = vec![CamInfo { position: pos, sse_den: 0.0, planes, ortho_px: 2.0 * sh.radius[k] / (256.0 * job.error_target), enough: 0.0 }];
        cams.extend(view(if k == 0 { (sh.radius[0] * 0.25).max(40.0) } else { sh.radius[0] * 0.75 }));
        let mut cand = st.settle(&cams, job.error_target, net, ch, status, &format!("frame {f} sun shadow {}", if k == 0 { "near" } else { "far" }))?;
        cand.retain(|t| st.tree.nodes[*t as usize].obb().in_frustum(&planes));
        g.shadow_clear(k);
        let (on, off): (Vec<u32>, Vec<u32>) = cand.iter().partition(|t| g.has_tile(**t));
        if !on.is_empty() { g.shadow_draw(k, &on, &vp); }
        // the rest by shape alone, many tiles to a buffer
        st.make_room_for_shapes(&off, frame);
        for group in off.chunks(1024) {
            st.guard.ok()?;
            g.relieve(&HashSet::new());
            let shapes = st.shapes_of(group, frame);
            g.shadow_shapes(k, &shapes, &vp);
        }
        g.flush();
        if k == 0 { counts.0 = cand.len() } else { counts.1 = cand.len() }
    }
    Ok(counts)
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
    /// start loading a tile; one still on disk from an earlier render is ready at once
    fn begin(&mut self, i: u32, net: &Net, ch: &Chans) {
        if self.tree.nodes[i as usize].state != State::Unloaded { return; }
        let url = self.tree.url(i);
        if self.tree.nodes[i as usize].kind == Kind::Glb && self.disk.adopt(i, &url) {
            self.tree.nodes[i as usize].state = State::Ready;
            return;
        }
        self.tree.nodes[i as usize].state = State::Loading;
        self.loading += 1;
        net.fetch(i, &url, ch.dl_tx.clone());
    }

    /// Takes in what arrived. While it waits (`block`) it starts the next of `more` for every one that is done, so
    /// `cap` are always on their way: asking again only once all had come left the connections idle half the time.
    fn pump(&mut self, net: &Net, ch: &Chans, block: bool, cap: usize, more: &mut dyn Iterator<Item = u32>) {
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
                                    Ok(()) => { self.refused = 0; self.tree.nodes[d.node as usize].state = State::Ready; }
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
                            self.refused = 0;
                        }
                        // rate-limited or a server hiccup even after net's back-off: try it again later
                        Ready::Failed(i, e) if e.contains("429") || e.contains("HTTP 5") || !e.starts_with("HTTP") => {
                            self.retried += 1;
                            self.tree.nodes[i as usize].state = State::Unloaded;
                        }
                        Ready::Failed(i, e) => {
                            self.failed += 1;
                            if e.starts_with("HTTP 4") { self.refused += 1; }
                            if self.failed < 20 { eprintln!("tile failed: {} ({})", net::bare(&self.tree.url(i)), e); }
                            self.tree.nodes[i as usize].state = State::Failed;
                        }
                    }
                }
                default(timeout) => break,
            }
            if !block && !got { break; }
            while block && self.loading < cap {
                let Some(i) = more.next() else { break };
                self.begin(i, net, ch);
            }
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
        if self.cached() <= self.ram_budget {
            return;
        }
        let before = self.dec_bytes + self.mip_bytes;
        let mut v: Vec<(u64, u32)> = self.dec.iter().map(|(k, (_, f))| (*f, *k)).collect();
        v.extend(self.mips.keys().filter(|k| !self.dec.contains_key(k)).map(|k| (0, *k)));
        v.sort_unstable();
        for (_, k) in v {
            if self.cached() <= self.ram_budget { break; }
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
        let cache = self.cached();
        let goal = cache.saturating_sub(own.saturating_sub(target));
        self.ram_budget = goal.min(self.ram_budget).max(512 << 20);
        let keep = self.ram_budget;
        self.ram_budget = goal;
        if self.shape_bytes as u64 > goal / 4 { self.shapes = HashMap::new(); self.shape_bytes = 0; }
        self.trim_to_budget(&HashSet::new());
        self.ram_budget = keep;
        self.dec.shrink_to_fit();
        self.mips.shrink_to_fit();
        crate::mem::release_all();
    }

    fn settle(&mut self, cams: &[CamInfo], target: f64, net: &Net, ch: &Chans, status: &Status, what: &str) -> anyhow::Result<Vec<u32>> {
        let t0 = Instant::now();
        let mut last_log = Instant::now();
        loop {
            self.guard.ok()?;
            // downloads in flight and parsed tilesets waiting are capped: queueing every
            // needed tile at once (50k+) let finished downloads and parsed JSON pile up in RAM
            let holding = self.guard.level() == crate::guard::Level::Hold;
            if holding && self.cached() > 0 {
                self.ease();
            }
            let cap = if holding { (self.max_loading / 8).max(4) } else { self.max_loading };
            let (mut draw, mut need) = (Vec::new(), Vec::new());
            self.tree.select(self.root, cams, target, &mut draw, &mut need);
            let mut pending = 0;
            let mut later = Vec::new();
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
                if n.state == State::Unloaded {
                    if self.loading < cap {
                        n.state = State::Loading;
                        self.loading += 1;
                        net.fetch(i, &url, ch.dl_tx.clone());
                    } else {
                        later.push(i);
                    }
                }
                pending += 1;
            }
            if pending == 0 {
                return Ok(draw);
            }
            self.pump(net, ch, true, cap, &mut later.into_iter());
            if session_over(self.refused, self.born.elapsed()) {
                let h = self.born.elapsed().as_secs_f64() / 3600.0;
                return Err(MapLost(format!("The map refused {} tiles after {h:.1} h: it needs a new session", self.refused)).into());
            }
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
            // one odd tile must not end a long render
            spared(format!("map tile {i}"), || decode::decode_glb(&b, &xf).ok())?.map(|d| (*i, d))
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

    /// everything kept in RAM to save decoding it again
    fn cached(&self) -> u64 {
        (self.dec_bytes + self.mip_bytes + self.shape_bytes) as u64
    }

    /// Shapes may take a quarter of the RAM budget. Those the last frame did without go first; when
    /// one frame alone needs more, the ones that don't fit are unpacked each time. (Dropping the
    /// oldest instead would drop each one just before it is needed again.)
    fn make_room_for_shapes(&mut self, ids: &[u32], frame: u64) {
        let cap = self.ram_budget as usize / 4;
        // two maps a frame share the cache: what this one needs counts as used from here on
        for i in ids {
            if let Some(e) = self.shapes.get_mut(i) { e.1 = frame; }
        }
        if self.shape_bytes > cap / 4 * 3 {
            let mut freed = 0;
            self.shapes.retain(|_, (d, used)| {
                let keep = *used + 1 >= frame;
                if !keep { freed += d.bytes(); }
                keep
            });
            self.shape_bytes -= freed;
            self.freed_since_collect += freed;
            self.collect_if_due();
        }
    }

    /// the shapes of these tiles, unpacked on all cores where they aren't kept
    fn shapes_of(&mut self, ids: &[u32], frame: u64) -> Vec<Arc<decode::Shape>> {
        let (disk, tree, dec, kept) = (&self.disk, &self.tree, &self.dec, &self.shapes);
        let got: Vec<(u32, Arc<decode::Shape>, bool)> = ids.par_iter().filter_map(|i| {
            if let Some((s, _)) = kept.get(i) { return Some((*i, s.clone(), false)); }
            if let Some((d, _)) = dec.get(i) { return Some((*i, Arc::new(decode::Shape::of(d)), true)); }
            let b = disk.get(*i)?;
            let xf = tree.xfs[tree.nodes[*i as usize].xf as usize];
            spared(format!("map tile {i}"), || decode::decode_shape(&b, &xf).ok())?.map(|d| (*i, Arc::new(d), true))
        }).collect();
        let cap = self.ram_budget as usize / 4;
        for (i, s, new) in &got {
            if *new && self.shape_bytes + s.bytes() <= cap {
                self.shape_bytes += s.bytes();
                self.shapes.insert(*i, (s.clone(), frame));
            }
        }
        got.into_iter().map(|x| x.1).collect()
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
            Some((*m, st.dec[m].0.images.iter().zip(lv).map(|(im, l)| spared(format!("a picture of map tile {m}"), || decode::build_chain(&im.bytes, *l))?).collect()))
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
        let mut fills = Vec::new();
        for m in chunk {
            let chains = if mip_skip { st.mips.get(m) } else { tmp.get(m) };
            let refs: Vec<Option<&decode::MipChain>> = match chains { Some(c) => c.iter().map(|x| x.as_ref()).collect(), None => vec![None; levels[m].len()] };
            let d = st.dec[m].0.clone();
            g.upload(*m, &d, &refs, &levels[m], &mut fills);
        }
        g.fill(&mut fills);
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
        // one line: the server reads the job's last line, and a multi-line message (a server's JSON reply)
        // would leave only its tail there, so a clean error looked like a crash
        let one = format!("{e:#}").split_whitespace().collect::<Vec<_>>().join(" ");
        log(&status, format!("ERROR: {}", if one.len() > 600 { format!("{}…", &one[..one.floor_char_boundary(600)]) } else { one }));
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

/// How much RAM the unpacked tiles may take. `asked` was enough for HD, but a city at 4K needs twice as much in
/// every frame and unpacked it anew each time, on machines with 30 GB free: with the limit left on automatic, a
/// PC with plenty gives more. (Not a Mac: the graphics memory comes out of the same RAM.)
fn tile_cache(asked: u64, automatic: bool, limit: u64, free: u64) -> u64 {
    if !automatic || cfg!(target_os = "macos") { return asked; }
    let room = (limit.saturating_sub(12 << 30) / 10 * 6).min(free / 100 * 35);
    asked.max(room.min(24 << 30))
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
    let ram_budget = tile_cache(job.ram_budget_mb << 20, job.max_ram_mb == 0, guard.limit, guard.last.lock().1);
    log(&status, format!("map tiles kept in RAM: up to {} MB", ram_budget >> 20));
    let mut st = Store { born: Instant::now(), refused: 0, tree, root, disk: Disk::open()?, dec: HashMap::new(), dec_bytes: 0, loading: 0, failed: 0, retried: 0, index_only: job.index_only, mips: HashMap::new(), mip_bytes: 0, shapes: HashMap::new(), shape_bytes: 0, guard, max_loading: (job.concurrency * 2).max(8), ram_budget, freed_since_collect: 0 };
    let (dl_tx, dl_rx) = unbounded();
    let (rd_tx, rd_rx) = unbounded();
    let ch = Chans { dl_tx, dl_rx, rd_tx, rd_rx };
    let mut gpu = if job.index_only { None } else { Some(Gpu::new(job.width, job.height, job.gpu_budget_mb << 20)?) };
    if let Some(g) = gpu.as_mut() { g.preview_path = Some(format!("{}/preview.jpg", job.out_dir)); }
    if let (Some(g), Some(a)) = (gpu.as_mut(), job.glare_assets.as_ref()) {
        let read = |f: &AssetFile| std::fs::read(&f.file).map_err(|e| anyhow::anyhow!("glare asset {}: {e}", f.file));
        let mut psfs = Vec::new();
        for f in &a.psfs {
            let b = read(f)?;
            anyhow::ensure!(b.len() == (f.w * f.h * 8) as usize, "PSF {} is {} bytes, expected {}", f.file, b.len(), f.w * f.h * 8);
            psfs.push((bytemuck::cast_slice::<u8, u16>(&b).to_vec(), f.w));
        }
        let rgba8 = |f: &Option<AssetFile>| -> anyhow::Result<Option<(Vec<u8>, u32, u32)>> {
            match f {
                Some(f) => {
                    let b = read(f)?;
                    anyhow::ensure!(b.len() == (f.w * f.h * 4) as usize, "{} is {} bytes, expected {}", f.file, b.len(), f.w * f.h * 4);
                    Ok(Some((b, f.w, f.h)))
                }
                None => Ok(None),
            }
        };
        g.glare_assets = Some(crate::glare::GlareAssets { psfs, dirt: rgba8(&a.dirt)?, drops: rgba8(&a.drops)? });
    }
    if let (Some(g), Some(c)) = (gpu.as_mut(), job.city_maps.as_ref()) {
        let read = |f: &AssetFile, bpp: u32| -> anyhow::Result<Vec<u8>> {
            let b = std::fs::read(&f.file).map_err(|e| anyhow::anyhow!("city map {}: {e}", f.file))?;
            anyhow::ensure!(b.len() == (f.w * f.h * bpp) as usize, "{} is {} bytes, expected {}", f.file, b.len(), f.w * f.h * bpp);
            Ok(b)
        };
        let (l, b, gr) = (read(&c.light, 8)?, read(&c.bridge, 4)?, read(&c.ground, 16)?);
        let wt = match &c.water { Some(w) => Some(read(w, 4)?), None => None };
        let rd = match &c.road { Some(w) => Some(read(w, 4)?), None => None };
        g.set_city_maps((&l, c.light.w, c.light.h), (&b, c.bridge.w, c.bridge.h), (&gr, c.ground.w, c.ground.h), c.water.as_ref().zip(wt.as_ref()).map(|(w, d)| (d.as_slice(), w.w, w.h)),
            c.road.as_ref().zip(rd.as_ref()).map(|(w, d)| (d.as_slice(), w.w, w.h)));
    }
    if let (Some(g), Some(j)) = (gpu.as_mut(), job.glass.clone()) {
        g.glass = Some(crate::glass::Glass::new(&g.device, j)?);
    }
    if let (Some(g), Some(d)) = (gpu.as_mut(), job.cloud_assets.as_ref()) {
        let a = crate::clouds::CloudAssets::load(d)?;
        let (dev, q) = (g.device.clone(), g.queue.clone());
        g.clouds.set_assets(&dev, &q, &a);
    }
    if let (Some(g), Some(f)) = (gpu.as_mut(), job.precip_seeds.as_ref()) {
        let b = std::fs::read(f).map_err(|e| anyhow::anyhow!("precip seeds {f}: {e}"))?;
        g.precip_seeds = Some(bytemuck::cast_slice::<u8, f32>(&b[..b.len() / 4 * 4]).to_vec());
    }
    if let (Some(g), Some(t)) = (gpu.as_mut(), job.traffic.as_ref()) {
        let (dev, q) = (g.device.clone(), g.queue.clone());
        g.traffic = Some(crate::traffic::Traffic::new(&dev, &q, t).map_err(|e| anyhow::anyhow!("traffic {}: {e}", t.dir))?);
    }
    if let (Some(g), Some(f)) = (gpu.as_mut(), job.stars_file.as_ref()) {
        let b = if f == "embedded" { include_bytes!("../../../public/assets/atmosphere/stars.bin").to_vec() } else { std::fs::read(f).map_err(|e| anyhow::anyhow!("stars {f}: {e}"))? };
        g.set_stars(&b);
    }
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
    let path: Option<Vec<DMat4>> = job.cameras.as_ref().map(|v| v.iter().map(|m| DMat4::from_cols_slice(m)).collect());
    if let Some(p) = &path {
        if p.len() < job.frames as usize + 1 { anyhow::bail!("camera path has {} matrices, {} frames need {}", p.len(), job.frames, job.frames + 1); }
    }
    let cam_at = |t: f64| -> DMat4 {
        match &path {
            Some(p) => {
                let i = (t.max(0.0).floor() as usize).min(p.len() - 1);
                let j = (i + 1).min(p.len() - 1);
                let fr = (t - i as f64).clamp(0.0, 1.0);
                let (sa, ra, ta) = p[i].to_scale_rotation_translation();
                let (_, rb, tb) = p[j].to_scale_rotation_translation();
                DMat4::from_scale_rotation_translation(sa, ra.slerp(rb, fr), ta.lerp(tb, fr))
            }
            None => cam0 * DMat4::from_translation(step * t),
        }
    };
    let full = match job.region { Some([x, y, w, h]) => Rect { x, y, w, h }, None => Rect { x: 0, y: 0, w: job.width, h: job.height } };
    let mut pieces = vec![full];
    let mut summary = Vec::new();
    let mut seen_ever: HashSet<u32> = HashSet::new();
    let mut prev: HashSet<u32> = HashSet::new();
    // per piece: the tiles front-most somewhere last frame (next frame's occluders)
    let mut vis: HashMap<Rect, HashSet<u32>> = HashMap::new();
    // split pieces remember their parent, so four small ones can merge back once they fit
    let mut parent_of: HashMap<Rect, Rect> = HashMap::new();
    let mut saves = Saves(Vec::new());
    let mut storm = crate::lightning::Storm::default();
    for f in job.first..job.frames {
        let mut piece_est: HashMap<Rect, u64> = HashMap::new();
        let t_frame = Instant::now();
        let (net0, req0) = (net.bytes.load(Ordering::Relaxed), net.requests.load(Ordering::Relaxed));
        let subs: Vec<DMat4> = match job.sub_cameras.as_ref().and_then(|v| v.get(f as usize)).filter(|v| !v.is_empty()) {
            Some(v) => v.iter().map(|m| DMat4::from_cols_slice(m)).collect(),
            None => (0..job.samples).map(|s| cam_at(f as f64 + job.shutter * (s as f64 + 0.5) / job.samples as f64)).collect(),
        };
        let ends = match job.sub_cameras.as_ref().and_then(|v| v.get(f as usize)).filter(|v| !v.is_empty()) {
            Some(_) => [subs[0], subs[subs.len() - 1]],
            None => [cam_at(f as f64), cam_at(f as f64 + job.shutter)],
        };
        let lenses: Vec<gpu::Lens> = match job.lenses.as_ref().and_then(|v| v.get(f as usize)).filter(|v| v.len() == subs.len()) {
            Some(v) => v.iter().map(|l| gpu::Lens { vfov: l[0].to_radians(), shift: [l[1], l[2]] }).collect(),
            None => vec![gpu::Lens { vfov: job.vfov_deg.to_radians(), shift: [0.0; 2] }; subs.len()],
        };
        let end_lenses = [lenses[0], lenses[lenses.len() - 1]];
        // passes over the averaged frame use the last sub-frame's camera and depth: its lens too
        let last_lens = end_lenses[1];
        let vfov = last_lens.vfov;
        let frame = f as u64 + 1;
        for k in st.disk.expire() {
            st.tree.nodes[k as usize].state = State::Unloaded;
            if let Some((d, _)) = st.dec.remove(&k) { st.dec_bytes -= d.ram_bytes; }
            if let Some((d, _)) = st.shapes.remove(&k) { st.shape_bytes -= d.bytes(); }
        }
        let draw_all = st.settle(&cam_infos(&ends, &end_lenses, &full, &job), job.error_target, &net, &ch, &status, &format!("frame {f} settle"))?;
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
        if g.compact_if_drifted() {
            log(&status, format!("frame {f}: GPU memory had drifted, dropped all tiles to start clean (now {} MB real)", g.vram_mb().0));
        }
        g.begin_frame(subs[0].w_axis.truncate());
        g.sub_cams = subs.clone();
        if g.traffic.is_some() {
            let (dev, q, o) = (g.device.clone(), g.queue.clone(), g.origin());
            g.traffic.as_mut().unwrap().prepare(&dev, &q, f as usize, subs.len(), o)?;
        }
        // texture level each image needs this frame: the GPU samples level log2(texels per pixel);
        // keep one finer level for trilinear blending and density spread
        let positions: Vec<DVec3> = subs.iter().map(|c| c.w_axis.truncate()).collect();
        let tv = lenses.iter().map(|l| (l.vfov * 0.5).tan()).fold(f64::INFINITY, f64::min);
        let th = tv * job.width as f64 / job.height as f64;
        let tv_max = lenses.iter().map(|l| (l.vfov * 0.5).tan()).fold(0.0, f64::max);
        // (the farthest corner, which a shifted lens moves out)
        let sh = lenses.iter().fold([0f64; 2], |a, l| [a[0].max(l.shift[0].abs()), a[1].max(l.shift[1].abs())]);
        let cos2 = 1.0 / (1.0 + (tv * (1.0 + sh[1])).powi(2) + (th * (1.0 + sh[0])).powi(2));
        {
            let (dev, q, o) = (g.device.clone(), g.queue.clone(), g.origin());
            if let Some(gl) = g.glass.as_mut() {
                let ts = Instant::now();
                let n = gl.frame(&dev, &q, f as usize, &subs, (tv_max * (1.0 + sh[1]), tv_max * job.width as f64 / job.height as f64 * (1.0 + sh[0])), o)?;
                log(&status, format!("frame {f}: {n} walls with windows {:.1}s{}", ts.elapsed().as_secs_f64(), if gl.reach.is_finite() { format!(", none past {:.0} m", gl.reach) } else { String::new() }));
            }
        }
        let px_angle = 2.0 * tv / job.height as f64 * cos2;
        let mip_skip = job.mip_skip;
        let mut atmos = match &job.atmosphere {
            Some(v) if !v.is_empty() => {
                let a = &v[(f as usize).min(v.len() - 1)];
                gpu::AtmosFrame {
                    sun: DVec3::from(a.sun),
                    sun_disc: a.sun_disc,
                    moon_radius: if a.moon.is_some() { a.moon_radius } else { 0.0 },
                    moon: a.moon.map(DVec3::from).unwrap_or(DVec3::Z),
                    lunar_scale: a.lunar_scale,
                    alt_corr: DVec3::from(a.alt_corr),
                    geo_err: a.geo_err,
                    albedo_scale: a.albedo_scale,
                    unlit: false,
                    pre_exposure: a.pre_exposure,
                    glass_reflections: a.water.as_ref().is_some_and(|w| w.glass > 0.0),
                    glass_found: g.glass.is_some(),
                    glass_far: a.water.as_ref().map_or(1.0, |w| w.glass_mix[2]),
                    city: a.city.as_ref().filter(|c| c.enu_to_tiles.len() == 16).map(|c| {
                        let m = DMat4::from_cols_slice(&c.enu_to_tiles);
                        gpu::CityFrame {
                            enu_rot: [m.x_axis.truncate().normalize(), m.y_axis.truncate().normalize(), m.z_axis.truncate().normalize()],
                            enu_origin: m.w_axis.truncate(),
                            has_map: c.has_map && job.city_maps.is_some(),
                            k: c.strength * c.cd_units,
                            urban: c.urban, urban_far: c.urban_far, street_on: c.street_on, occupancy: c.occupancy, beta: c.beta, sky_glow: c.sky_glow,
                            // radians per pixel of this render (the app's is per preview pixel)
                            px_angle: 2.0 * (vfov / 2.0).tan() / job.height as f64,
                            frame_h: job.height as f64,
                            pat_off: c.pat_off, minor_radius: c.minor_radius, map_half: c.map_half, water_z: c.water_z, ground_z: c.ground_z, ground_on: c.ground_on,
                            glow: c.glow_color, fill: c.fill_color,
                        }
                    }).unwrap_or_default(),
                    stars: a.stars.filter(|_| job.stars_file.is_some()).map(|m| {
                        // column-major: rows of the rotation are (m0, m3, m6), ...
                        [DVec3::new(m[0], m[3], m[6]), DVec3::new(m[1], m[4], m[7]), DVec3::new(m[2], m[5], m[8])]
                    }),
                    // Viewport.tsx setStarScale: a star's illuminance over the solid angle of its
                    // 2 x 2 pixels (vertical angle per pixel from this render's own height)
                    star_k: {
                        let pa = 2.0 * (vfov / 2.0).tan() / job.height as f64;
                        let mag_m2_lux = 2.54e-6 * 10f64.powf(0.8);
                        mag_m2_lux / (pa * pa * 4.0) * (1.44 / 327680.0)
                    },
                    star_px: 2.0,
                    snow: a.snow.clamp(0.0, 1.0),
                    bounce: a.bounce,
                    flash: [[0.0; 8]; 32],
                    px_angle: 2.0 * (vfov / 2.0).tan() / job.height as f64,
                    shadow: a.shadow.as_ref().filter(|s| s.on > 0.0 && s.view0.len() == 16 && s.view1.len() == 16).map(|s| gpu::ShadowFrame {
                        view: [DMat4::from_cols_slice(&s.view0), DMat4::from_cols_slice(&s.view1)], radius: s.radius, far: s.far, shift: s.shift, on: s.on,
                    }),
                }
            }
            _ => gpu::AtmosFrame { unlit: true, sun: DVec3::Z, pre_exposure: 1.0, ..Default::default() },
        };
        // lightning: each sub-frame's flash (the strokes last ~14 ms) and the channels
        let mut bolts: Option<(Vec<f32>, f64, f64)> = None;
        if let Some(lj) = job.atmosphere.as_ref().filter(|v| !v.is_empty()).and_then(|v| v[(f as usize).min(v.len() - 1)].lightning.as_ref()) {
            let fps = if lj.fps > 0.0 { lj.fps } else { 24.0 };
            let n = job.samples.max(1) as f64;
            let ts: Vec<f64> = (0..job.samples.max(1)).map(|s| lj.time + (job.shutter * (s as f64 + 0.5) / n - job.shutter * 0.5) / fps).collect();
            let fl = storm.frame(lj, &ts, &subs);
            for (i, x) in fl.iter().enumerate().take(32) {
                atmos.flash[i] = [x.dir.x as f32, x.dir.y as f32, x.dir.z as f32, x.lux as f32, x.sky as f32, x.fill as f32, lj.cd_units as f32, 0.0];
            }
            let v = storm.bolts(lj, &ts, subs.last().unwrap());
            if !v.is_empty() { bolts = Some((v, lj.time, lj.cd_units * atmos.pre_exposure)); }
        }
        let water_u = match &job.atmosphere {
            Some(v) if !v.is_empty() => v[(f as usize).min(v.len() - 1)].water.as_ref().filter(|w| w.strength > 0.0 || w.glass > 0.0)
                .map(|w| water_uniforms(w, subs.last().unwrap(), g.origin(), &atmos, last_lens, job.width, job.height, g.glass.as_ref().filter(|x| x.mirror.is_some()).map(|x| x.axes()))),
            _ => None,
        };
        {
            let cj = match &job.atmosphere {
                Some(v) if !v.is_empty() => v[(f as usize).min(v.len() - 1)].clouds.clone(),
                _ => None,
            };
            let ts = Instant::now();
            let (dev, q) = (g.device.clone(), g.queue.clone());
            match cj.filter(|_| job.cloud_assets.is_some()) {
                Some(c) => {
                    let u = crate::clouds::uniforms(&c, g.origin(), job.width, job.height, vfov);
                    g.clouds.frame(&dev, &q, Some((&u, c.shadow_map_size.max(1))), 8);
                    let _ = dev.poll(wgpu::PollType::Wait);
                    log(&status, format!("frame {f}: cloud shadow maps {:.1}s", ts.elapsed().as_secs_f64()));
                }
                None => g.clouds.frame(&dev, &q, None, 0),
            }
        }
        if let Some(sh) = atmos.shadow {
            let ts = Instant::now();
            // the picture's cameras, at no more detail than it has `dist` metres away
            let view = |dist: f64| cam_infos(&ends, &end_lenses, &full, &job).into_iter().map(|c| CamInfo { enough: c.sse_den * job.error_target * dist, ..c }).collect();
            let n = render_shadows(&mut st, g, &sh, &view, &job, &net, &ch, &status, frame, f)?;
            log(&status, format!("frame {f}: sun shadows {:.1}s, {} + {} tiles, {} MB of shapes kept", ts.elapsed().as_secs_f64(), n.0, n.1, st.shape_bytes >> 20));
        }
        let mut levels: HashMap<u32, Vec<u32>> = HashMap::new();
        let (mut n_cand, mut n_occl, mut n_draw, mut n_vis, mut iters) = (0usize, 0usize, 0usize, 0usize, 0usize);
        let mut i = 0;
        while i < pieces.len() {
            let p = pieces[i];
            if g.relieve(&HashSet::new()) {
                log(&status, format!("frame {f} piece {}/{}: GPU memory past 85% of what Windows allows, dropped all tiles ({} MB real now)", i + 1, pieces.len(), g.vram_mb().0));
            }
            let (pw, ph) = (p.w + 2 * MARGIN, p.h + 2 * MARGIN);
            let cand = st.settle(&cam_infos(&ends, &end_lenses, &p, &job), job.error_target, &net, &ch, &status, &format!("frame {f} piece {}/{}", i + 1, pieces.len()))?;
            let vps: Vec<DMat4> = subs.iter().enumerate().map(|(s, c)| gpu::sample_vp(&p, job.width, job.height, lenses[s], c, s)).collect();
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
                                let mut fills = Vec::new();
                                for t in &group {
                                    if let Some((d, _)) = st.dec.remove(t) {
                                        st.dec_bytes -= d.ram_bytes;
                                        bytes += d.prims.iter().map(|p| (p.vertices.len() + p.indices.len() * 4) as u64).sum::<u64>();
                                        let none = vec![None; d.images.len()];
                                        g.upload(*t, &d, &none, &vec![u32::MAX; d.images.len()], &mut fills);
                                    }
                                }
                                g.fill(&mut fills);
                                batch.extend(group);
                            }
                            if batch.is_empty() { break; }
                            g.probe_draw(&p, &batch, &vps[0]);
                            hz = Some(Hiz::build(g.probe_depth(&p), pw, ph));
                            for t in &batch {
                                g.drop_tile(*t);
                            }
                            g.flush();
                            g.note_fixed();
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
            g.preview_label = format!("frame {} · piece {} / {}", f + 1, i + 1, pieces.len());
            g.preview_gain = job.camera_look.as_ref().and_then(|v| v.get((f as usize).min(v.len().saturating_sub(1)))).map_or([1.0; 3], |c| c.wb_gains.map(|w| w * c.exposure));
            let seen = g.render_piece(&p, &draw, &vps, &positions, &atmos, &ids);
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
        // the live view shows every frame whole at least once
        g.preview_label = format!("frame {}", f + 1);
        g.preview_now();
        let look = job.camera_look.as_ref().filter(|v| !v.is_empty()).map(|v| {
            let c = &v[(f as usize).min(v.len() - 1)];
            gpu::CameraFrame {
                exposure: c.exposure, wb: c.wb_gains, distortion: c.distortion, mumps: c.mumps, lens_fill: c.lens_fill, ca: c.ca, vignette: c.vignette,
                lens_contrast: c.lens_contrast, halation: c.halation, diff_blur: c.diff_blur, rs_skew: c.rs_skew, mode: c.mode,
                curve: c.curve, transform: if c.look.len() == 72 || c.transform != 3 { c.transform } else { 0 }, look: c.look.clone(), gamut: c.gamut, grain: c.grain, sharpen: c.sharpen,
                dynamic_range: c.dynamic_range, medium: c.medium, time: c.time,
                dof: c.dof.as_ref().filter(|d| d.enabled).map(|d| crate::dof::DofFrame {
                    focal_mm: d.focal_mm, f_number: d.f_number, focus_m: d.focus_m, sensor_w_mm: d.sensor_w_mm, tilt_shift: d.tilt_shift,
                    tilt: d.tilt, tilt_axis: d.tilt_axis, blades: d.blades, blade_curve: d.blade_curve, blade_rotation: d.blade_rotation,
                    squeeze: d.squeeze, ana_bend: d.ana_bend, cat_eye: d.cat_eye, bokeh_edge: d.bokeh_edge, onion: d.onion, edge_soft: d.edge_soft,
                    fringe: d.fringe, highlight_threshold: d.highlight_threshold, samples: d.quality,
                }),
                glare: c.glare.as_ref().map(glare_frame),
                codec: c.codec,
                water: water_u,
            }
        });
        if let Some(wu) = water_u.as_ref() { g.apply_water(wu); }
        if let Some((verts, time, scale)) = bolts.take() { g.apply_bolts(&verts, last_lens, time, scale); }
        if g.traffic.is_some() { g.apply_sky_traffic(&lenses, atmos.sun, atmos.pre_exposure as f32); }
        if let Some(p) = job.atmosphere.as_ref().filter(|v| !v.is_empty()).and_then(|v| v[(f as usize).min(v.len() - 1)].precip.as_ref()).filter(|p| p.rain.max(p.snow) > 0.001) {
            g.apply_precip(p, subs.last().unwrap(), last_lens);
        }
        if let Some([lw, lh]) = job.label_depth {
            let z = g.read_label_depth(lw.max(1), lh.max(1));
            let p = format!("{}/frame_{:04}.depth", job.out_dir, f);
            saves.0.push(std::thread::spawn(move || save_whole(&p, bytemuck::cast_slice::<f32, u8>(&z))));
        }
        if job.encoded_hdr {
            if let Some(l) = look.as_ref() {
                let raw = g.read_frame16(l);
                let p = format!("{}/frame_{:04}.f16", job.out_dir, f);
                saves.0.push(std::thread::spawn(move || save_whole(&p, &raw)));
            }
        }
        let rgba = if job.encoded_hdr { Vec::new() } else { g.read_frame(look.as_ref()) };
        if job.hdr {
            let raw = g.read_accum();
            let p = format!("{}/frame_{:04}.rgba16f", job.out_dir, f);
            saves.0.push(std::thread::spawn(move || save_whole(&p, &raw)));
        }
        let (w, h, path) = (job.width, job.height, format!("{}/frame_{:04}.png", job.out_dir, f));
        // written in the background; joined before the job ends (the job runs in its own process
        // now, which exits right after DONE - Mac run 9 lost frame_0011.png half written)
        saves.0.retain(|h| !h.is_finished());
        if !rgba.is_empty() { saves.0.push(std::thread::spawn(move || {
            // written under a temporary name and renamed: the app reads frames while the job runs
            let tmp = format!("{path}.part.png");
            match image::save_buffer(&tmp, &rgba, w, h, image::ColorType::Rgba8) {
                Ok(()) => { if let Err(e) = std::fs::rename(&tmp, &path) { eprintln!("could not save {path}: {e}"); } }
                Err(e) => eprintln!("could not save {path}: {e}"),
            }
        })); }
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
        if st.cached() > st.ram_budget {
            let mut v: Vec<(u64, u32)> = st.dec.iter().map(|(k, (_, f))| (*f, *k)).collect();
            v.extend(st.mips.keys().filter(|k| !st.dec.contains_key(k)).map(|k| (0, *k)));
            v.sort_unstable();
            for (used, k) in v {
                if st.cached() <= st.ram_budget || used >= frame { break; }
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

/// WGS84 geodetic (degrees, metres) -> ECEF
pub(crate) fn geodetic_to_ecef(lon: f64, lat: f64, h: f64) -> DVec3 {
    let (a, e2) = (6378137.0f64, 6.69437999014e-3f64);
    let (sl, cl) = lat.to_radians().sin_cos();
    let (so, co) = lon.to_radians().sin_cos();
    let n = a / (1.0 - e2 * sl * sl).sqrt();
    DVec3::new((n + h) * cl * co, (n + h) * cl * so, (n * (1.0 - e2) + h) * sl)
}

/// east, north, up at an ECEF point (up = the ellipsoid normal, as 3d-tiles-renderer's)
pub(crate) fn enu_at(p: DVec3) -> [DVec3; 3] {
    let r2 = DVec3::new(6378137.0f64.powi(2), 6378137.0f64.powi(2), 6356752.314245179f64.powi(2));
    let up = (p / r2).normalize();
    let east = DVec3::new(-p.y, p.x, 0.0).normalize();
    let north = up.cross(east).normalize();
    [east, north, up]
}

/// the app's WaterEffect.sync, for this frame's last sub-frame camera (`cam`: camera -> tileset frame)
fn water_uniforms(w: &WaterJob, cam: &DMat4, origin: DVec3, a: &gpu::AtmosFrame, lens: gpu::Lens, width: u32, height: u32, around: Option<[DVec3; 3]>) -> crate::water::WaterU {
    let f4 = |v: DVec3, x: f64| [v.x as f32, v.y as f32, v.z as f32, x as f32];
    let pos = cam.w_axis.truncate();
    let rot = [cam.x_axis.truncate().normalize(), cam.y_axis.truncate().normalize(), cam.z_axis.truncate().normalize()];
    let view_dir = |d: DVec3| DVec3::new(rot[0].dot(d), rot[1].dot(d), rot[2].dot(d));
    // waves anchored to a fixed 0.1 degree cell, as the app (geocentric lat of the camera, rounded)
    let len = pos.length();
    let lat = (pos.z / len).asin().to_degrees();
    let lon = pos.y.atan2(pos.x).to_degrees();
    let anchor = geodetic_to_ecef((lon * 10.0).round() / 10.0, (lat * 10.0).round() / 10.0, 0.0);
    let e = enu_at(anchor);
    // rows of view -> ENU: row i = (e_i . cam_x, e_i . cam_y, e_i . cam_z)
    let row = |ei: DVec3| DVec3::new(ei.dot(rot[0]), ei.dot(rot[1]), ei.dot(rot[2]));
    let ce = pos - anchor;
    let tv = (lens.vfov * 0.5).tan();
    let dir = w.wave_dir_deg.to_radians();
    let c = &a.city;
    let (m2e, cam_m, rect) = if c.has_map {
        let r = |ei: DVec3| DVec3::new(ei.dot(rot[0]), ei.dot(rot[1]), ei.dot(rot[2]));
        let ce = pos - c.enu_origin;
        ([r(c.enu_rot[0]), r(c.enu_rot[1]), r(c.enu_rot[2])], DVec3::new(c.enu_rot[0].dot(ce), c.enu_rot[1].dot(ce), c.enu_rot[2].dot(ce)), [0.0, 0.0, c.map_half as f32, 1.0])
    } else {
        ([DVec3::X, DVec3::Y, DVec3::Z], DVec3::ZERO, [0.0, 0.0, 1.0, 0.0])
    };
    let sh = a.shadow;
    let shm = |k: usize| sh.map(|s| (s.view[k] * DMat4::from_translation(origin)).as_mat4().to_cols_array()).unwrap_or([0.0; 16]);
    crate::water::WaterU {
        tan: [(tv * width as f64 / height as f64) as f32, tv as f32, width as f32, height as f32],
        v2e0: f4(row(e[0]), 0.0),
        v2e1: f4(row(e[1]), 0.0),
        v2e2: f4(row(e[2]), 0.0),
        cam_enu: f4(DVec3::new(e[0].dot(ce), e[1].dot(ce), e[2].dot(ce)), w.time),
        sun_view: f4(view_dir(a.sun.normalize_or_zero()), w.strength),
        sun_e: f4(DVec3::from(w.sun_e) * a.pre_exposure, w.reflect.max(0.0)),
        wind: [dir.sin() as f32, dir.cos() as f32, (2.0 + w.wind * 14.0) as f32, w.wave_height.max(0.0) as f32],
        m2e0: f4(m2e[0], 0.0),
        m2e1: f4(m2e[1], 0.0),
        m2e2: f4(m2e[2], 0.0),
        cam_enu_m: f4(cam_m, if w.ocean { 1.0 } else { 0.0 }),
        map_rect: rect,
        cr0: f4(rot[0], lens.shift[0]),
        cr1: f4(rot[1], lens.shift[1]),
        cr2: f4(rot[2], 0.0),
        cam_rel: f4(pos - origin, sh.map(|s| s.on).unwrap_or(0.0)),
        sh_view0: shm(0),
        sh_view1: shm(1),
        sh: [sh.map(|s| s.radius[0]).unwrap_or(1.0) as f32, sh.map(|s| s.radius[1]).unwrap_or(1.0) as f32, 1.0 / gpu::SHADOW_SIZE as f32, (2.0 * tv / height as f64) as f32],
        sh_far: [sh.map(|s| s.far[0]).unwrap_or(2.0) as f32, sh.map(|s| s.far[1]).unwrap_or(2.0) as f32, 1.0, 0.0],
        sh_shift: sh.map(|s| s.shift.map(|x| x as f32)).unwrap_or([0.0; 4]),
        glass: [w.glass.max(0.0) as f32, w.glass_mix[0].max(0.0) as f32, w.glass_mix[1].max(0.0) as f32, if around.is_some() { (w.glass_gain * a.pre_exposure) as f32 } else { 0.0 }],
        g2e: around.map_or([[0.0; 4]; 3], |m| m.map(|x| f4(row(x), 0.0))),
    }
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    #[test]
    fn one_refusal_ends_only_an_old_session() {
        let h = |h: f64| std::time::Duration::from_secs_f64(h * 3600.0);
        assert!(!super::session_over(0, h(5.0)));
        assert!(!super::session_over(1, h(0.1)));
        assert!(!super::session_over(49, h(2.0)));
        assert!(super::session_over(50, h(0.1)));
        assert!(super::session_over(1, h(2.6)));
    }

    #[test]
    fn tile_cache_grows_only_where_there_is_room() {
        let gb = |x: f64| (x * (1u64 << 30) as f64) as u64;
        let mb = |x: u64| super::tile_cache(8000 << 20, true, gb(x as f64 * 0.6), gb(x as f64 * 0.7)) >> 20;
        assert_eq!((mb(16), mb(32)), (8000, 8000));
        assert!((15_000..17_000).contains(&mb(64)) && mb(256) == 24 << 10);
        // little of it free right now, or a limit set by hand
        assert_eq!(super::tile_cache(8000 << 20, true, gb(38.0), gb(6.0)) >> 20, 8000);
        assert_eq!(super::tile_cache(3000 << 20, false, gb(38.0), gb(44.0)) >> 20, 3000);
    }
}
