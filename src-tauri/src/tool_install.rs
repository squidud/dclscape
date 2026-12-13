//! One-click install of the splat scan tools (COLMAP, a splat trainer, FFmpeg),
//! so nobody has to hunt for release links.
//!
//! Windows: the official release zips are downloaded with the system curl and
//! unpacked with the system tar (both ship with Windows 10 1803 and later) into
//! the app's tools folder, where `capture::locate_tool` finds them.
//! macOS: Brush comes from its GitHub release (Apple silicon only); COLMAP and
//! FFmpeg have no official macOS downloads, so they come from Homebrew.

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::capture::{locate_tool, tools_dir};

#[derive(Default)]
pub struct ToolInstall(pub std::sync::Mutex<Option<Arc<AtomicBool>>>);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    tool: String,
    /// What is happening, for the panel
    message: String,
    /// bytes so far / total, while downloading
    done: u64,
    total: u64,
}

struct Ctx<'a> {
    app: &'a AppHandle,
    cancel: &'a AtomicBool,
}

impl Ctx<'_> {
    fn emit(&self, tool: &str, message: &str, done: u64, total: u64) {
        let _ = self.app.emit("tools-progress", Progress { tool: tool.into(), message: message.into(), done, total });
    }
    fn check(&self) -> Result<(), String> {
        if self.cancel.load(Ordering::Relaxed) { Err("Install cancelled".into()) } else { Ok(()) }
    }
}

fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

fn system_tool(name: &str) -> PathBuf {
    if cfg!(windows) {
        let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        root.join("System32").join(format!("{name}.exe"))
    } else {
        PathBuf::from("/usr/bin").join(name)
    }
}

/// Size of the file at `url` after redirects, from the last Content-Length.
fn remote_size(url: &str) -> u64 {
    let out = hidden(Command::new(system_tool("curl")).args(["-sIL", "--max-time", "30", url])).output();
    out.ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case("content-length").then(|| v.trim().parse::<u64>().ok()).flatten()
        })
        .last()
        .unwrap_or(0)
}

/// Download `url` to `dest`, reporting progress by watching the file grow.
fn download(ctx: &Ctx, tool: &str, url: &str, dest: &Path) -> Result<(), String> {
    ctx.check()?;
    let total = remote_size(url);
    let part = dest.with_extension("part");
    let _ = fs::remove_file(&part);
    let mut child = hidden(
        Command::new(system_tool("curl"))
            .args(["-fL", "--retry", "3", "--connect-timeout", "30", "-o"])
            .arg(&part)
            .arg(url)
            .stdout(Stdio::null())
            .stderr(Stdio::piped()),
    )
    .spawn()
    .map_err(|e| format!("Could not start the download ({e})"))?;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if !status.success() {
                let mut err = String::new();
                if let Some(mut s) = child.stderr.take() {
                    use std::io::Read;
                    let _ = s.read_to_string(&mut err);
                }
                let _ = fs::remove_file(&part);
                return Err(format!("Downloading {tool} failed: {}", err.trim().lines().last().unwrap_or("curl error")));
            }
            break;
        }
        if ctx.cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = fs::remove_file(&part);
            return Err("Install cancelled".into());
        }
        let done = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        ctx.emit(tool, &format!("Downloading {tool}"), done, total);
        std::thread::sleep(Duration::from_millis(250));
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// Unpack a .zip or .tar.xz with the system tar into `into` (replaced if present).
fn extract(ctx: &Ctx, tool: &str, archive: &Path, into: &Path) -> Result<(), String> {
    ctx.check()?;
    ctx.emit(tool, &format!("Unpacking {tool}"), 0, 0);
    let _ = fs::remove_dir_all(into);
    fs::create_dir_all(into).map_err(|e| e.to_string())?;
    let out = hidden(Command::new(system_tool("tar")).arg("-xf").arg(archive).arg("-C").arg(into))
        .output()
        .map_err(|e| format!("Could not unpack {tool} ({e})"))?;
    let _ = fs::remove_file(archive);
    if !out.status.success() {
        return Err(format!("Unpacking {tool} failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(())
}

fn fetch_and_unpack(ctx: &Ctx, tool: &str, url: &str, folder: &str) -> Result<(), String> {
    let dir = tools_dir().ok_or("No tools folder")?;
    let downloads = dir.join("_downloads");
    fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
    let name = url.rsplit('/').next().unwrap_or("download");
    let archive = downloads.join(name);
    download(ctx, tool, url, &archive)?;
    extract(ctx, tool, &archive, &dir.join(folder))
}

#[cfg(windows)]
fn has_nvidia_gpu() -> bool {
    system_tool("nvidia-smi").is_file()
        || hidden(Command::new("nvidia-smi").arg("-L")).output().map(|o| o.status.success()).unwrap_or(false)
}

#[cfg(windows)]
fn install(ctx: &Ctx) -> Result<(), String> {
    if locate_tool("colmap").is_none() {
        // the CUDA build needs an NVIDIA driver; the plain build runs anywhere
        let url = if has_nvidia_gpu() {
            "https://github.com/colmap/colmap/releases/download/4.2.1/colmap-x64-windows-cuda.zip"
        } else {
            "https://github.com/colmap/colmap/releases/download/4.2.1/colmap-x64-windows-nocuda.zip"
        };
        fetch_and_unpack(ctx, "COLMAP", url, "colmap")?;
    }
    if locate_tool("opensplat").is_none() && locate_tool("brush_app").is_none() {
        fetch_and_unpack(ctx, "Brush", "https://github.com/ArthurBrussee/brush/releases/download/v0.3.0/brush-app-x86_64-pc-windows-msvc.zip", "brush")?;
    }
    if locate_tool("ffmpeg").is_none() {
        fetch_and_unpack(ctx, "FFmpeg", "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-gpl-8.1.zip", "ffmpeg")?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn brew() -> Option<PathBuf> {
    ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].iter().map(PathBuf::from).find(|p| p.is_file())
}

#[cfg(target_os = "macos")]
fn brew_install(ctx: &Ctx, formulae: &[&str]) -> Result<(), String> {
    let brew = brew().ok_or("FFmpeg (and COLMAP) install through Homebrew on macOS, and Homebrew isn't installed. Use Install Homebrew, then try again.")?;
    ctx.emit("Homebrew", &format!("Installing {} with Homebrew", formulae.join(" and ")), 0, 0);
    let mut child = Command::new(&brew)
        .arg("install")
        .args(formulae)
        .env("HOMEBREW_NO_ENV_HINTS", "1")
        .env("NONINTERACTIVE", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run Homebrew ({e})"))?;
    let stderr = child.stderr.take();
    let err_log = std::thread::spawn(move || {
        stderr.map(|s| BufReader::new(s).lines().map_while(Result::ok).collect::<Vec<_>>().join("\n")).unwrap_or_default()
    });
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if ctx.cancel.load(Ordering::Relaxed) {
                let _ = child.kill();
                break;
            }
            let line = line.trim_start_matches("==> ").trim();
            if !line.is_empty() { ctx.emit("Homebrew", line, 0, 0); }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let err = err_log.join().unwrap_or_default();
    ctx.check()?;
    if !status.success() {
        return Err(format!("Homebrew could not install {}: {}", formulae.join(" and "), err.trim().lines().last().unwrap_or("unknown error")));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn install(ctx: &Ctx) -> Result<(), String> {
    let mut formulae = Vec::new();
    if locate_tool("colmap").is_none() { formulae.push("colmap"); }
    if locate_tool("ffmpeg").is_none() { formulae.push("ffmpeg"); }
    if !formulae.is_empty() { brew_install(ctx, &formulae)?; }
    if locate_tool("opensplat").is_none() && locate_tool("brush_app").is_none() {
        if !cfg!(target_arch = "aarch64") {
            return Err("Brush, the splat trainer, only has a download for Apple silicon Macs. On an Intel Mac, build OpenSplat or Brush from source and put it in the tools folder.".into());
        }
        fetch_and_unpack(ctx, "Brush", "https://github.com/ArthurBrussee/brush/releases/download/v0.3.0/brush-app-aarch64-apple-darwin.tar.xz", "brush")?;
    }
    Ok(())
}

#[cfg(windows)]
fn install_ffmpeg_only(ctx: &Ctx) -> Result<(), String> {
    if locate_tool("ffmpeg").is_none() {
        fetch_and_unpack(ctx, "FFmpeg", "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-gpl-8.1.zip", "ffmpeg")?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn install_ffmpeg_only(ctx: &Ctx) -> Result<(), String> {
    if locate_tool("ffmpeg").is_none() { brew_install(ctx, &["ffmpeg"])?; }
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn install_ffmpeg_only(_ctx: &Ctx) -> Result<(), String> {
    Err("Install FFmpeg with your package manager.".into())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn install(_ctx: &Ctx) -> Result<(), String> {
    Err("Automatic install is available on Windows and macOS. Install COLMAP, Brush and FFmpeg with your package manager.".into())
}

fn run_install(app: AppHandle, what: &'static str, f: fn(&Ctx) -> Result<(), String>) -> impl std::future::Future<Output = Result<(), String>> {
    async move {
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let state = app.state::<ToolInstall>();
            let mut slot = state.0.lock().map_err(|e| e.to_string())?;
            if slot.is_some() { return Err(format!("{what} are already being installed")); }
            *slot = Some(Arc::clone(&cancel));
        }
        let worker = app.clone();
        let flag = Arc::clone(&cancel);
        let result = tauri::async_runtime::spawn_blocking(move || f(&Ctx { app: &worker, cancel: &flag })).await;
        if let Ok(mut slot) = app.state::<ToolInstall>().0.lock() { *slot = None; }
        result.map_err(|e| e.to_string())?
    }
}

/// Download and install whichever scan tools are missing. Emits `tools-progress`.
#[tauri::command]
pub async fn install_capture_tools(app: AppHandle) -> Result<(), String> {
    run_install(app, "The scan tools", install).await
}

/// Download and install FFmpeg alone (for MOV / ProRes export). Emits `tools-progress`.
#[tauri::command]
pub async fn install_ffmpeg(app: AppHandle) -> Result<(), String> {
    run_install(app, "Tools", install_ffmpeg_only).await
}

#[tauri::command]
pub fn cancel_tool_install(state: State<'_, ToolInstall>) -> Result<(), String> {
    if let Some(flag) = state.0.lock().map_err(|e| e.to_string())?.as_ref() { flag.store(true, Ordering::Relaxed); }
    Ok(())
}

/// Whether Homebrew is present (macOS only; always true elsewhere, where it isn't needed).
#[tauri::command]
pub fn has_homebrew() -> bool {
    #[cfg(target_os = "macos")]
    { brew().is_some() }
    #[cfg(not(target_os = "macos"))]
    { true }
}

/// Open Terminal with Homebrew's official installer (it asks for the Mac's password there).
#[tauri::command]
pub fn install_homebrew() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let script = r#"tell application "Terminal"
  activate
  do script "/bin/bash -c \"$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\""
end tell"#;
        Command::new("osascript").arg("-e").arg(script).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    { Err("Homebrew is only used on macOS".into()) }
}
