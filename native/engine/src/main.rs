//! Prototype control: a local HTTP port the app (or a test page) drives.
//! POST /run {key, job} starts a job; GET /status reads progress. The key is
//! held in memory only and never logged.

mod decode;
mod engine;
mod fsx;
mod gpu;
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

fn main() {
    let port = std::env::args().nth(1).unwrap_or_else(|| "5200".into());
    let server = tiny_http::Server::http(format!("127.0.0.1:{port}")).expect("port");
    println!("dcl-engine listening on 127.0.0.1:{port}");
    match vram::Vram::new().and_then(|v| v.query()) {
        Some((c, b)) => println!("GPU memory (from Windows): this process {} MB, allowed {} MB", c >> 20, b >> 20),
        None => println!("GPU memory: Windows did not report it (budget falls back to the job's)"),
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
                match serde_json::from_str::<Run>(&body) {
                    Err(e) => tiny_http::Response::from_string(format!("bad request: {e}")).with_status_code(400),
                    Ok(_) if *busy.lock() => tiny_http::Response::from_string("busy").with_status_code(409),
                    Ok(run) => {
                        *busy.lock() = true;
                        let (st, b) = (status.clone(), busy.clone());
                        std::thread::spawn(move || {
                            if let Err(e) = engine::run(run.job, engine::Auth { key: run.key, ion_token: run.ion_token, ion_asset: run.ion_asset }, st.clone()) {
                                let s = format!("ERROR: {e}");
                                println!("{s}");
                                *st.lock() = s;
                            }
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
