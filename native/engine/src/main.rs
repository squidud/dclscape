//! Prototype control: a local HTTP port the app (or a test page) drives.
//! POST /run {key, job} starts a job; GET /status reads progress. The key is
//! held in memory only and never logged.

mod decode;
mod engine;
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
