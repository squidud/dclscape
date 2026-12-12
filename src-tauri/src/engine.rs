//! The native render engine (native/engine), bundled next to the app as dcl-engine[.exe]
//! (tauri.conf.json bundle.externalBin). Started on the first export that uses it, on a free
//! local port; the page talks to it over HTTP. Stopped when the app quits.

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

#[derive(Default)]
pub struct Engine(Mutex<Option<(Child, u16)>>);

fn engine_path() -> Result<std::path::PathBuf, String> {
  let exe = std::env::current_exe().map_err(|e| e.to_string())?;
  let dir = exe.parent().ok_or("no app folder")?;
  let name = if cfg!(windows) { "dcl-engine.exe" } else { "dcl-engine" };
  let p = dir.join(name);
  if p.exists() { Ok(p) } else { Err(format!("the render engine is missing ({})", p.display())) }
}

/// the engine's port, starting it if it isn't running
#[tauri::command]
pub fn engine_start(state: tauri::State<Engine>) -> Result<u16, String> {
  let mut g = state.0.lock().map_err(|_| "engine lock")?;
  if let Some((c, port)) = g.as_mut() {
    if matches!(c.try_wait(), Ok(None)) { return Ok(*port); }
  }
  let port = std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map_err(|e| e.to_string())?.port();
  let mut cmd = Command::new(engine_path()?);
  cmd.arg(port.to_string()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
  }
  let child = cmd.spawn().map_err(|e| format!("could not start the render engine: {e}"))?;
  *g = Some((child, port));
  Ok(port)
}

pub fn stop(state: &Engine) {
  if let Ok(mut g) = state.0.lock() {
    if let Some((mut c, _)) = g.take() { let _ = c.kill(); let _ = c.wait(); }
  }
}
