//! Prototype control: a local HTTP port the app (or a test page) drives.
//! POST /run {key, job} starts a job; GET /status reads progress. The key is
//! held in memory only and never logged.

mod decode;
mod dof;
mod engine;
mod glare;
mod water;
mod precip;
mod lightning;
mod traffic;
mod dfg_lut;
mod clouds;
mod fsx;
mod gpu;
mod guard;
mod mem;
mod net;
mod tileset;
mod vram;

#[global_allocator]
static ALLOC: mem::Counting = mem::Counting;

use parking_lot::Mutex;
use std::sync::Arc;

#[derive(serde::Deserialize)]
struct Run {
    #[serde(default)]
    key: String,
    /// Google tiles through Cesium ion: the ion token and asset id
    #[serde(default)]
    ion_token: String,
    #[serde(default)]
    ion_asset: String,
    job: engine::Job,
}

/// Each job runs in its own process (this program with JOB_CHILD_ARG), its request on stdin and its
/// log lines on stdout. When the job ends or the memory guard stops it, the process exits and the
/// OS gets every byte back. (Mac run 2, 2026-12-10: after a guard stop the server still held
/// 9.4 GB of freed-but-kept malloc regions; malloc_zone_pressure_relief did not return them.)
/// The token travels through the pipe only, never on the command line or on disk.
const JOB_CHILD_ARG: &str = "--job-child";

fn job_child() -> i32 {
    let mut body = String::new();
    if std::io::stdin().read_to_string(&mut body).is_err() {
        println!("ERROR: could not read the job");
        return 2;
    }
    let run: Run = match serde_json::from_str(&body) {
        Ok(r) => r,
        Err(e) => {
            println!("ERROR: bad job: {e}");
            return 2;
        }
    };
    drop(body);
    let status: engine::Status = Arc::new(Mutex::new(String::new()));
    // run() logs every line (stdout included), its error too
    match engine::run(run.job, engine::Auth { key: run.key, ion_token: run.ion_token, ion_asset: run.ion_asset }, status) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

/// start a job process, feed it the request and follow its log lines into `status`
fn run_child(body: String, status: engine::Status) {
    use std::io::{BufRead, Write};
    use std::process::{Command, Stdio};
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            *status.lock() = format!("ERROR: could not find the engine program to start the job: {e}");
            return;
        }
    };
    let mut child = match Command::new(exe).arg(JOB_CHILD_ARG).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn() {
        Ok(c) => c,
        Err(e) => {
            *status.lock() = format!("ERROR: could not start the job process: {e}");
            return;
        }
    };
    *status.lock() = "starting".into();
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(body.as_bytes());
        // dropping stdin closes it: the child reads to the end
    }
    drop(body);
    // the DONE line is followed by the per-frame summary: keep all of it in the status
    let mut done: Option<String> = None;
    if let Some(out) = child.stdout.take() {
        for line in std::io::BufReader::new(out).lines() {
            let Ok(line) = line else { break };
            println!("{line}");
            if let Some(d) = done.as_mut() {
                d.push('\n');
                d.push_str(&line);
                *status.lock() = d.clone();
            } else if line.starts_with("DONE in") {
                done = Some(line.clone());
                *status.lock() = line;
            } else {
                *status.lock() = line;
            }
        }
    }
    let code = child.wait();
    let last = status.lock().clone();
    let ended_cleanly = last.starts_with("DONE in") || last.starts_with("ERROR:");
    if !ended_cleanly {
        let how = match code {
            Ok(c) => format!("{c}"),
            Err(e) => format!("unknown ({e})"),
        };
        *status.lock() = format!("ERROR: the job process ended unexpectedly ({how}); last line: {last}");
        println!("{}", status.lock());
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--alloc-test") {
        mem::alloc_test();
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--vram-test") {
        if let Err(e) = gpu::vram_test() { println!("vram test failed: {e}"); }
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--glare-test") {
        // --glare-test frame.f16 W H job.json out.f16 : the job's first frame's glare over a given frame
        let a: Vec<String> = std::env::args().collect();
        let frame = std::fs::read(&a[2]).expect("frame");
        let (w, h): (u32, u32) = (a[3].parse().unwrap(), a[4].parse().unwrap());
        let job: engine::Job = serde_json::from_slice(&std::fs::read(&a[5]).expect("job")).expect("job json");
        let mut g = gpu::Gpu::new(w, h, 256 << 20).expect("gpu");
        let ga = job.glare_assets.clone().unwrap_or_default();
        let psfs = ga.psfs.iter().map(|f| (bytemuck::cast_slice::<u8, u16>(&std::fs::read(&f.file).unwrap()).to_vec(), f.w)).collect();
        let rd = |f: &Option<engine::AssetFile>| f.as_ref().map(|f| (std::fs::read(&f.file).unwrap(), f.w, f.h));
        g.glare_assets = Some(glare::GlareAssets { psfs, dirt: rd(&ga.dirt), drops: rd(&ga.drops) });
        let gj = job.camera_look.as_ref().unwrap()[0].glare.clone().unwrap();
        let gf = engine::glare_frame(&gj);
        std::fs::write(&a[6], g.debug_glare(&frame, &gf)).unwrap();
        println!("glare test written");
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--post-test") {
        // runs the camera, lens blur and glare shaders once on an empty frame
        let mut g = gpu::Gpu::new(320, 180, 256 << 20).expect("gpu");
        let psf = vec![0x3c00u16; 64 * 64 * 4];
        g.glare_assets = Some(glare::GlareAssets { psfs: vec![(psf, 64)], dirt: Some((vec![128u8; 64 * 36 * 4], 64, 36)), drops: None });
        let c = gpu::CameraFrame {
            exposure: 1.0, wb: [1.0; 3], transform: 0, gamut: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0], dynamic_range: 13.0, curve: 1,
            dof: Some(dof::DofFrame { focal_mm: 35.0, f_number: 2.0, focus_m: 10.0, sensor_w_mm: 36.0, tilt_shift: [0.7, 0.4, 0.0, 0.0], blades: 9.0, blade_curve: 0.5, squeeze: 1.0, highlight_threshold: 1.0, samples: 64, ..Default::default() }),
            glare: Some(glare::GlareFrame { enabled: true, exposure: 1.0, psf: Some(0), psf_density: 1.0, glare: 0.01, sprite_full: 0.8, squeeze: 1.0, ghost_count: 6.0, ghost_gain: 10.0, ghost_tints: vec![[1.0; 3]; 12], blades: 9.0, streak: 0.01, streak_length: 1.0, halo: 0.05, dirt: true, dirt_amount: 0.5, rain_drops: true, drop_density: 0.5, dirt_blur: 0.005, sun_uv: [0.5, 0.5], sun_vis: 1.0, sun_ghost: [1.0; 3], ..Default::default() }),
            ..Default::default()
        };
        let px = g.read_frame(Some(&c));
        println!("post test ok: {} bytes", px.len());
        return;
    }
    if std::env::args().nth(1).as_deref() == Some(JOB_CHILD_ARG) {
        std::process::exit(job_child());
    }
    let port = std::env::args().nth(1).unwrap_or_else(|| "5200".into());
    let server = tiny_http::Server::http(format!("127.0.0.1:{port}")).expect("port");
    println!("dcl-engine listening on 127.0.0.1:{port}");
    match vram::Vram::new().and_then(|v| v.query()) {
        Some((c, b)) => println!("GPU memory (from the OS): this process {} MB, allowed {} MB", c >> 20, b >> 20),
        None => println!("GPU memory: the OS did not report it (budget falls back to the job's)"),
    }
    let status: engine::Status = Arc::new(Mutex::new("idle".into()));
    let busy = Arc::new(Mutex::new(false));
    let cors = |r: tiny_http::Response<std::io::Cursor<Vec<u8>>>| {
        r.with_header("Access-Control-Allow-Origin: http://localhost:5178".parse::<tiny_http::Header>().unwrap())
            .with_header("Access-Control-Allow-Headers: *".parse::<tiny_http::Header>().unwrap())
            .with_header("Access-Control-Allow-Methods: GET, POST, OPTIONS".parse::<tiny_http::Header>().unwrap())
    };
    for mut req in server.incoming_requests() {
        let resp = match (req.method(), req.url()) {
            (tiny_http::Method::Options, _) => tiny_http::Response::from_string(""),
            (tiny_http::Method::Get, "/status") => tiny_http::Response::from_string(status.lock().clone()),
            (tiny_http::Method::Post, "/run") => {
                let mut body = String::new();
                let _ = req.as_reader().read_to_string(&mut body);
                // checked here so a bad request is answered at once; the job process parses it again
                match serde_json::from_str::<Run>(&body) {
                    Err(e) => tiny_http::Response::from_string(format!("bad request: {e}")).with_status_code(400),
                    Ok(_) if *busy.lock() => tiny_http::Response::from_string("busy").with_status_code(409),
                    Ok(_) => {
                        *busy.lock() = true;
                        let (st, b) = (status.clone(), busy.clone());
                        std::thread::spawn(move || {
                            run_child(body, st);
                            *b.lock() = false;
                        });
                        tiny_http::Response::from_string("started")
                    }
                }
            }
            _ => tiny_http::Response::from_string("not found").with_status_code(404),
        };
        let _ = req.respond(cors(resp));
    }
}

use std::io::Read;
