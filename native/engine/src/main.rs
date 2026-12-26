//! Prototype control: a local HTTP port the app (or a test page) drives.
//! POST /run {key, job} starts a job; GET /status reads progress. The key is
//! held in memory only and never logged.

mod decode;
mod dof;
mod engine;
mod glare;
mod glass;
mod water;
mod precip;
mod lightning;
mod traffic;
mod dfg_lut;
mod arena;
mod awake;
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
    engine::report_crashes();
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
        // not 1: worth another try, with a new session (run_child)
        Err(e) if e.is::<engine::MapLost>() => 4,
        // or with an empty graphics card
        Err(e) if e.is::<gpu::CardFull>() => 5,
        Err(_) => 1,
    }
}

/// Run a job in a process of its own. If that process crashes, start a new one at the frame it had
/// reached: it begins with an empty graphics card and empty memory, and a long render isn't lost.
/// The same frame is tried three times at most.
fn run_child(mut body: String, status: engine::Status, slot: Arc<Mutex<Option<std::process::Child>>>, dir: std::path::PathBuf, stop: Arc<Mutex<bool>>) {
    let (mut first, mut tries) = (0u32, 1);
    loop {
        let end = run_once(&body, &status, &slot, &dir, &stop);
        if *stop.lock() {
            *status.lock() = "ERROR: cancelled".into();
            return;
        }
        let Some((why, reached)) = end else { return };
        // the last frame it finished may not have been saved yet: that one again
        let at = reached.unwrap_or(first).max(first);
        tries = if at > first { 1 } else { tries + 1 };
        first = at;
        let mut v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
        if tries > 3 || !v["job"].is_object() {
            *status.lock() = format!("ERROR: {why}");
            println!("{}", status.lock());
            return;
        }
        let line = format!("{why}. Starting again at frame {first}");
        append_log(&dir, &line);
        println!("{line}");
        *status.lock() = line;
        v["job"]["first"] = first.into();
        v["job"]["again"] = true.into();
        body = v.to_string();
        std::thread::sleep(std::time::Duration::from_secs(2));
    }
}

/// start a job process, feed it the request and follow its log lines into `status`. None: it ended by
/// itself, done or with an error of its own; else why it crashed and the last frame it finished
fn run_once(body: &str, status: &engine::Status, slot: &Mutex<Option<std::process::Child>>, dir: &std::path::Path, stop: &Mutex<bool>) -> Option<(String, Option<u32>)> {
    use std::io::{BufRead, Write};
    use std::process::{Command, Stdio};
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            *status.lock() = format!("ERROR: could not find the engine program to start the job: {e}");
            return None;
        }
    };
    let mut child = match Command::new(exe).arg(JOB_CHILD_ARG).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn() {
        Ok(c) => c,
        Err(e) => {
            *status.lock() = format!("ERROR: could not start the job process: {e}");
            return None;
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(body.as_bytes());
        // dropping stdin closes it: the child reads to the end
    }
    let stdout = child.stdout.take();
    // kept where /cancel can reach it; a stop that came while it was starting applies now
    {
        let mut sl = slot.lock();
        if *stop.lock() {
            let _ = child.kill();
            append_log(dir, "STOP applied: it was requested while the job was starting");
        }
        *sl = Some(child);
    }
    // the DONE line is followed by the per-frame summary: keep all of it in the status
    let mut done: Option<String> = None;
    // an error is shown once it's clear that the job isn't started again
    let mut error: Option<String> = None;
    let mut reached: Option<u32> = None;
    let mut last = String::new();
    if let Some(out) = stdout {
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
            } else if line.starts_with("ERROR:") {
                error = Some(line);
            } else {
                if let Some(n) = line.strip_prefix("FRAME ").and_then(|l| l.split(':').next()).and_then(|n| n.parse().ok()) { reached = Some(n); }
                last = line.clone();
                *status.lock() = line;
            }
        }
    }
    let code = match slot.lock().take() { Some(mut c) => c.wait(), None => Err(std::io::Error::other("cancelled")) };
    let how = match &code { Ok(c) => format!("{c}"), Err(e) => format!("unknown ({e})") };
    // in the job's own log too, so a render that was cut off says how (kept with the last few runs' logs)
    append_log(dir, &format!("job process ended: {how}"));
    if done.is_some() { return None; }
    // 1 and 2: the job itself gave up with a reason (no memory, no key, a bad job); again would end the same
    match (error, code.ok().and_then(|c| c.code())) {
        (Some(e), Some(1 | 2)) => { *status.lock() = e; None }
        (Some(e), _) => Some((e.trim_start_matches("ERROR:").trim().to_string(), reached)),
        (None, _) => Some((format!("the job process ended unexpectedly ({how}); last line: {last}"), reached)),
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
        let mut c = gpu::CameraFrame {
            exposure: 1.0, wb: [1.0; 3], transform: 0, gamut: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0], dynamic_range: 13.0, curve: 1,
            dof: Some(dof::DofFrame { focal_mm: 35.0, f_number: 2.0, focus_m: 10.0, sensor_w_mm: 36.0, tilt_shift: [0.7, 0.4, 0.0, 0.0], blades: 9.0, blade_curve: 0.5, squeeze: 1.0, highlight_threshold: 1.0, samples: 64, ..Default::default() }),
            glare: Some(glare::GlareFrame { enabled: true, exposure: 1.0, psf: Some(0), psf_density: 1.0, glare: 0.01, sprite_full: 0.8, squeeze: 1.0, ghost_count: 6.0, ghost_gain: 10.0, ghost_tints: vec![[1.0; 3]; 12], blades: 9.0, streak: 0.01, streak_length: 1.0, halo: 0.05, dirt: true, dirt_amount: 0.5, rain_drops: true, drop_density: 0.5, dirt_blur: 0.005, sun_uv: [0.5, 0.5], sun_vis: 1.0, sun_ghost: [1.0; 3], ..Default::default() }),
            ..Default::default()
        };
        for (m, k) in [(0, true), (2, false), (3, false)] {
            c.medium = m;
            c.codec = k.then_some(engine::CodecJob { comp: 0.6, nr: 0.5, sharp: 0.5, c420: 1.0, punch: 0.5 });
            assert_eq!(g.read_frame(Some(&c)).len(), 320 * 180 * 4);
        }
        c.medium = 0;
        c.codec = None;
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
    let child: Arc<Mutex<Option<std::process::Child>>> = Arc::new(Mutex::new(None));
    // a stop that came while a job was starting (before its process was attached)
    let stop_pending: Arc<Mutex<bool>> = Arc::new(Mutex::new(false));
    // where the running (or last) job writes its frames, and where the app's uploads go
    let out_dir: Arc<Mutex<Option<std::path::PathBuf>>> = Arc::new(Mutex::new(None));
    let up_dir = std::env::temp_dir().join(format!("dcl-engine-up-{port}"));
    let _ = std::fs::remove_dir_all(&up_dir);
    // on its own thread: tens of GB can take a while to delete, and the app waits for the first answer
    std::thread::spawn(|| sweep_old(&std::env::temp_dir(), std::time::Duration::from_secs(14 * 86400), |p| {
        std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], p).into(), std::time::Duration::from_millis(500)).is_ok()
    }));
    // only the app's own pages (dev server, the desktop app) may talk to the engine
    const ORIGINS: [&str; 4] = ["http://localhost:5178", "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
    // a plain file name inside one of our folders, never a path
    let safe = |n: &str| -> Option<String> {
        let n = urlencoding_decode(n);
        (!n.is_empty() && n.len() < 200 && n.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) && !n.starts_with('.')).then_some(n)
    };
    for mut req in server.incoming_requests() {
        let origin = req.headers().iter().find(|h| h.field.equiv("Origin")).map(|h| h.value.as_str().to_string());
        let allowed = origin.as_deref().map(|o| ORIGINS.contains(&o)).unwrap_or(true);
        let url = req.url().split('?').next().unwrap_or("").to_string();
        let method = req.method().clone();
        let resp: tiny_http::Response<std::io::Cursor<Vec<u8>>> = if !allowed {
            tiny_http::Response::from_string("forbidden").with_status_code(403)
        } else { match (&method, url.as_str()) {
            (tiny_http::Method::Options, _) => tiny_http::Response::from_string(""),
            (tiny_http::Method::Get, "/status") => tiny_http::Response::from_string(status.lock().clone()),
            (tiny_http::Method::Get, "/ping") => tiny_http::Response::from_string(format!("dcl-engine {}", env!("CARGO_PKG_VERSION"))),
            (tiny_http::Method::Post, "/clear") => {
                // a new export: drop the last one's uploads
                let _ = std::fs::remove_dir_all(&up_dir);
                tiny_http::Response::from_string("ok")
            }
            (tiny_http::Method::Post, "/cancel") => {
                // the app says why (the user cancelled, or which error ended the export on its side)
                let mut why = String::new();
                let _ = req.as_reader().take(2000).read_to_string(&mut why);
                let why = if why.trim().is_empty() { "no reason given".to_string() } else { why.trim().replace(['\n', '\r'], " ") };
                let running = child.lock().is_some();
                // also for a job whose process is not attached yet, or is about to be started again
                if *busy.lock() { *stop_pending.lock() = true; }
                if let Some(d) = out_dir.lock().clone() {
                    append_log(&d, &format!("STOP requested by the app{}: {why}", if running { "" } else { " (no job running)" }));
                }
                println!("stop requested by the app: {why}");
                if let Some(c) = child.lock().as_mut() { let _ = c.kill(); }
                tiny_http::Response::from_string("ok")
            }
            (tiny_http::Method::Post, u) if u.starts_with("/upload/") => match safe(&u[8..]) {
                None => tiny_http::Response::from_string("bad name").with_status_code(400),
                Some(n) => {
                    let mut b = Vec::new();
                    let _ = req.as_reader().read_to_end(&mut b);
                    let p = up_dir.join(&n);
                    match std::fs::create_dir_all(&up_dir).and_then(|_| std::fs::write(&p, &b)) {
                        Ok(()) => tiny_http::Response::from_string(p.to_string_lossy().replace('\\', "/")),
                        Err(e) => tiny_http::Response::from_string(format!("could not save: {e}")).with_status_code(500),
                    }
                }
            },
            (m, u) if u.starts_with("/out/") && (*m == tiny_http::Method::Get || *m == tiny_http::Method::Delete) => {
                match (safe(&u[5..]), out_dir.lock().clone()) {
                    (Some(n), Some(d)) => {
                        let p = d.join(&n);
                        if *m == tiny_http::Method::Delete {
                            let _ = std::fs::remove_file(&p);
                            tiny_http::Response::from_string("ok")
                        } else {
                            match std::fs::read(&p) {
                                Ok(b) => tiny_http::Response::from_data(b),
                                Err(_) => tiny_http::Response::from_string("not yet").with_status_code(404),
                            }
                        }
                    }
                    _ => tiny_http::Response::from_string("not found").with_status_code(404),
                }
            }
            (tiny_http::Method::Post, "/run") => {
                let mut body = String::new();
                let _ = req.as_reader().read_to_string(&mut body);
                // checked here so a bad request is answered at once; the job process parses it again
                match serde_json::from_str::<Run>(&body) {
                    Err(e) => tiny_http::Response::from_string(format!("bad request: {e}")).with_status_code(400),
                    Ok(_) if *busy.lock() => tiny_http::Response::from_string("busy").with_status_code(409),
                    Ok(_) => {
                        // no out_dir: a fresh folder of our own in the temp folder
                        let mut v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                        let given = v["job"]["out_dir"].as_str().unwrap_or("").to_string();
                        let dir = if given.is_empty() {
                            let d = std::env::temp_dir().join(format!("dcl-engine-out-{port}"));
                            rotate_out(&d);
                            v["job"]["out_dir"] = serde_json::Value::String(d.to_string_lossy().replace('\\', "/"));
                            body = v.to_string();
                            d
                        } else { std::path::PathBuf::from(given) };
                        let run_dir = dir.clone();
                        *out_dir.lock() = Some(dir);
                        *busy.lock() = true;
                        // before answering: the app polls /status at once and must not read the last run's ERROR
                        *status.lock() = "starting".into();
                        *stop_pending.lock() = false;
                        let (st, b, c, sp) = (status.clone(), busy.clone(), child.clone(), stop_pending.clone());
                        std::thread::spawn(move || {
                            run_child(body, st, c, run_dir, sp);
                            *b.lock() = false;
                        });
                        tiny_http::Response::from_string("started")
                    }
                }
            }
            _ => tiny_http::Response::from_string("not found").with_status_code(404),
        } };
        let mut resp = resp
            .with_header("Access-Control-Allow-Headers: *".parse::<tiny_http::Header>().unwrap())
            .with_header("Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS".parse::<tiny_http::Header>().unwrap());
        if let (Some(o), true) = (origin.as_deref(), allowed) {
            resp = resp.with_header(format!("Access-Control-Allow-Origin: {o}").parse::<tiny_http::Header>().unwrap());
        }
        let _ = req.respond(resp);
    }
}

use std::io::Read;

/// a line in a job's engine.log from the server process (the job process writes the rest)
fn append_log(dir: &std::path::Path, line: &str) {
    use std::io::Write;
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if let Ok(mut f) = std::fs::File::options().create(true).append(true).open(dir.join("engine.log")) {
        let _ = writeln!(f, "[engine server, unix time {secs}] {line}");
    }
}

/// Before a new job: keep the last two runs' logs (out-1 the latest, out-2 the one before) instead of
/// deleting them, so a render that stopped can still be read after the next one starts. Their frame
/// files are dropped (they can be hundreds of MB); engine.log, job.json and the last preview stay.
fn rotate_out(d: &std::path::Path) {
    let old = |k: u32| std::path::PathBuf::from(format!("{}-{k}", d.to_string_lossy()));
    let _ = std::fs::remove_dir_all(old(2));
    let _ = std::fs::rename(old(1), old(2));
    if d.exists() && std::fs::rename(d, old(1)).is_err() {
        // a file still open somewhere: fall back to clearing it as before
        let _ = std::fs::remove_dir_all(d);
    }
    if let Ok(rd) = std::fs::read_dir(old(1)) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with("frame_") { let _ = std::fs::remove_file(e.path()); }
        }
    }
}

/// Each engine uses a port of its own, and names its folders after it. Uploads of engines that no longer run are
/// deleted (a long shot leaves 10-20 GB); their finished frames and logs go once they are `keep` old.
/// A job's downloaded map goes by itself when the job ends or is killed (engine.rs Disk): this is for what a power cut
/// leaves on Windows, and for the folder that all jobs shared in versions up to 0.7.8.
fn sweep_old(temp: &std::path::Path, keep: std::time::Duration, running: impl Fn(u16) -> bool) {
    let Ok(rd) = std::fs::read_dir(temp) else { return };
    let day = keep.min(std::time::Duration::from_secs(86400));
    let unused = |p: &std::path::Path, long: std::time::Duration| std::fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > long);
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        // tile addresses of a render that was killed, from versions before they went by themselves (up to 4 GB each)
        if name.starts_with("dcl-engine-urls-") && name.ends_with(".bin") && e.file_type().is_ok_and(|t| t.is_file()) {
            if unused(&e.path(), day) { let _ = std::fs::remove_file(e.path()); }
            continue;
        }
        if name.starts_with(engine::TILE_CACHE) && name.ends_with(".bin") && e.file_type().is_ok_and(|t| t.is_file()) {
            if !fsx::in_use(&e.path()) { let _ = std::fs::remove_file(e.path()); }
            continue;
        }
        if name == "dcl-engine-cache" && e.file_type().is_ok_and(|t| t.is_dir()) {
            // a job of such a version may still run, on any port: its folder stays until a day after the last tile came
            let Ok(files) = std::fs::read_dir(e.path()) else { continue };
            if files.flatten().all(|f| unused(&f.path(), day) && !fsx::in_use(&f.path())) { let _ = std::fs::remove_dir_all(e.path()); }
            continue;
        }
        let (rest, uploads) = match (name.strip_prefix("dcl-engine-up-"), name.strip_prefix("dcl-engine-out-")) {
            (Some(r), _) => (r, true),
            (_, Some(r)) => (r, false),
            _ => continue,
        };
        // a plain folder of ours, never a link to somewhere else
        if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) { continue; }
        // out-<port>-1 and -2 hold the logs of the runs before
        let Some(port) = rest.split('-').next().and_then(|p| p.parse::<u16>().ok()) else { continue };
        if (uploads || unused(&e.path(), keep)) && !running(port) { let _ = std::fs::remove_dir_all(e.path()); }
    }
}

/// %XX in a URL path segment
fn urlencoding_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        // the two hex digits as bytes: slicing the str there panicked when a multi-byte character followed the %
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) { out.push(v); i += 3; continue; }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    #[test]
    fn url_decode_handles_odd_input() {
        assert_eq!(super::urlencoding_decode("frame_0001.png"), "frame_0001.png");
        assert_eq!(super::urlencoding_decode("a%20b"), "a b");
        assert_eq!(super::urlencoding_decode("%é"), "%é");
        assert_eq!(super::urlencoding_decode("x%"), "x%");
        assert_eq!(super::urlencoding_decode("x%4"), "x%4");
        assert_eq!(super::urlencoding_decode("%zz"), "%zz");
    }

    #[test]
    fn sweep_deletes_only_what_dead_engines_left() {
        let base = std::env::temp_dir().join(format!("dcl-sweep-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let names = ["dcl-engine-up-5001", "dcl-engine-up-5002", "dcl-engine-out-5001", "dcl-engine-out-5001-1", "dcl-engine-cache", "dcl-engine-up-mine", "other"];
        for n in names {
            std::fs::create_dir_all(base.join(n)).unwrap();
            std::fs::write(base.join(n).join("a.bin"), b"x").unwrap();
        }
        let urls = base.join("dcl-engine-urls-9080-1798142462664.bin");
        std::fs::write(&urls, b"x").unwrap();
        let left = |b: &std::path::Path| names.iter().filter(|n| b.join(n).exists()).copied().collect::<Vec<_>>();
        // 5002 still runs; nothing is old yet
        super::sweep_old(&base, std::time::Duration::from_secs(3600), |p| p == 5002);
        assert_eq!(left(&base), ["dcl-engine-up-5002", "dcl-engine-out-5001", "dcl-engine-out-5001-1", "dcl-engine-cache", "dcl-engine-up-mine", "other"]);
        assert!(urls.exists());
        std::thread::sleep(std::time::Duration::from_millis(20));
        super::sweep_old(&base, std::time::Duration::ZERO, |p| p == 5002);
        assert!(!urls.exists());
        assert_eq!(left(&base), ["dcl-engine-up-5002", "dcl-engine-up-mine", "other"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// a folder of its own for one test
    fn folder(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("dcl-{name}-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn sweep_clears_dead_jobs_maps_but_not_a_running_ones() {
        use crate::fsx::FileExt;
        let base = folder("sweep-map");
        // what a power cut leaves: a file that nobody has open, however new
        let dead = base.join(format!("{}4242-1798142462664-0.bin", crate::engine::TILE_CACHE));
        std::fs::write(&dead, b"x").unwrap();
        let live = base.join(format!("{}4243-1798142462664-0.bin", crate::engine::TILE_CACHE));
        let job = crate::fsx::scratch_file(&live).unwrap();
        job.seek_write(b"a tile", 0).unwrap();
        // not ours: a folder of that name, and another ending
        std::fs::create_dir(base.join("dcl-engine-tiles-mine.bin")).unwrap();
        std::fs::write(base.join("dcl-engine-tiles-1.txt"), b"x").unwrap();
        let had_name = live.exists();
        // no engine answers on any port: that must not matter to a job that is running
        super::sweep_old(&base, std::time::Duration::ZERO, |_| false);
        assert!(!dead.exists());
        // (on Windows it keeps its name; elsewhere it never had one that anybody could delete)
        assert_eq!((live.exists(), had_name), (cfg!(windows), cfg!(windows)));
        job.seek_write(b"another", 6).unwrap();
        let mut b = [0u8; 13];
        assert_eq!(job.seek_read(&mut b, 0).unwrap(), 13);
        assert_eq!(&b, b"a tileanother");
        assert!(base.join("dcl-engine-tiles-mine.bin").exists() && base.join("dcl-engine-tiles-1.txt").exists());
        drop(job);
        assert!(!live.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn sweep_clears_the_old_shared_map_once_nobody_writes_to_it() {
        let base = folder("sweep-shared");
        let shared = base.join("dcl-engine-cache");
        std::fs::create_dir(&shared).unwrap();
        let ago = |h: u64| std::time::SystemTime::now() - std::time::Duration::from_secs(h * 3600);
        let file = |n: &str, h: u64| {
            let f = std::fs::File::create(shared.join(n)).unwrap();
            f.set_modified(ago(h)).unwrap();
        };
        let sweep = || super::sweep_old(&base, std::time::Duration::from_secs(14 * 86400), |_| false);
        // a job of an earlier version got a tile an hour ago: it may still run
        file("tiles.idx", 40);
        file("tiles.bin", 1);
        sweep();
        assert!(shared.join("tiles.bin").exists() && shared.join("tiles.idx").exists());
        file("tiles.bin", 25);
        sweep();
        assert!(!shared.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Windows says who has a file open: an old version's job keeps its map there, however long ago the last tile came
    #[cfg(windows)]
    #[test]
    fn sweep_leaves_an_open_shared_map() {
        let base = folder("sweep-open");
        let shared = base.join("dcl-engine-cache");
        std::fs::create_dir(&shared).unwrap();
        let f = std::fs::File::create(shared.join("tiles.bin")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        super::sweep_old(&base, std::time::Duration::ZERO, |_| false);
        assert!(shared.join("tiles.bin").exists());
        drop(f);
        super::sweep_old(&base, std::time::Duration::ZERO, |_| false);
        assert!(!shared.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rotate_keeps_two_runs_logs_without_frames() {
        let base = std::env::temp_dir().join(format!("dcl-rotate-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let d = base.join("out");
        for run in 1..=3 {
            super::rotate_out(&d);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("engine.log"), format!("run {run}")).unwrap();
            std::fs::write(d.join("frame_0000.png"), b"x").unwrap();
            super::append_log(&d, "job process ended: exit code: 1");
        }
        super::rotate_out(&d);
        let read = |k: u32| std::fs::read_to_string(base.join(format!("out-{k}")).join("engine.log")).unwrap();
        assert!(!d.exists());
        assert!(read(1).starts_with("run 3") && read(1).contains("job process ended"));
        assert!(read(2).starts_with("run 2"));
        assert!(!base.join("out-3").exists());
        assert!(!base.join("out-1").join("frame_0000.png").exists());
        let _ = std::fs::remove_dir_all(&base);
    }
}
