//! Finds FFmpeg (for MOV / ProRes export) and installs it on request, so nobody
//! has to hunt for release links.
//!
//! Windows: the release zip is downloaded with the system curl and unpacked with
//! the system tar (both ship with Windows 10 1803 and later) into the app's tools
//! folder, where `locate_tool` finds it.
//! macOS: FFmpeg has no official download, so it comes from Homebrew.

use std::fs;
#[cfg(target_os = "macos")]
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

/// The app's own tools folder (…/com.dclscape.app/tools). An FFmpeg release
/// unzipped in here is found without touching PATH.
static TOOLS_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init_tools_dir(app: &AppHandle) {
    if let Ok(dir) = app.path().app_local_data_dir() {
        let tools = dir.join("tools");
        let _ = fs::create_dir_all(&tools);
        let _ = TOOLS_DIR.set(tools);
    }
}

#[cfg(windows)]
fn tools_dir() -> Option<PathBuf> {
    TOOLS_DIR.get().cloned()
}

/// Find `name` in `dir` or its subfolders (release zips nest a version folder and bin/).
fn find_in(dir: &Path, name: &str, depth: u32) -> Option<PathBuf> {
    let direct = dir.join(name);
    if direct.is_file() {
        return Some(direct);
    }
    if depth == 0 {
        return None;
    }
    let mut subdirs: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_dir())
        .collect();
    subdirs.sort();
    subdirs.iter().find_map(|d| find_in(d, name, depth - 1))
}

pub(crate) fn locate_tool(program: &str) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        format!("{program}.exe")
    } else {
        program.to_owned()
    };
    let mut directories: Vec<_> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if cfg!(target_os = "macos") {
        directories.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
    }
    directories
        .into_iter()
        .map(|folder| folder.join(&name))
        .find(|p| p.is_file())
        .or_else(|| TOOLS_DIR.get().and_then(|d| find_in(d, &name, 4)))
}

static INSTALLING: Mutex<()> = Mutex::new(());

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
}

impl Ctx<'_> {
    fn emit(&self, tool: &str, message: &str, done: u64, total: u64) {
        let _ = self.app.emit("tools-progress", Progress { tool: tool.into(), message: message.into(), done, total });
    }
}

#[cfg(windows)]
fn hidden(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000) // CREATE_NO_WINDOW
}

#[cfg(windows)]
fn system_tool(name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("System32").join(format!("{name}.exe"))
}

#[cfg(windows)]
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

#[cfg(windows)]
/// Download `url` to `dest`, reporting progress by watching the file grow.
fn download(ctx: &Ctx, tool: &str, url: &str, dest: &Path) -> Result<(), String> {
    let total = remote_size(url);
    let part = dest.with_extension("part");
    let _ = fs::remove_file(&part);
    // -sS: errors only. Its progress lines would fill the pipe on a slow line, and it would wait for good
    let mut child = hidden(
        Command::new(system_tool("curl"))
            .args(["-fsSL", "--retry", "3", "--connect-timeout", "30", "-o"])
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
        let done = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        ctx.emit(tool, &format!("Downloading {tool}"), done, total);
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

#[cfg(windows)]
/// Unpack a .zip or .tar.xz with the system tar into `into` (replaced if present).
fn extract(ctx: &Ctx, tool: &str, archive: &Path, into: &Path) -> Result<(), String> {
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

#[cfg(windows)]
fn fetch_and_unpack(ctx: &Ctx, tool: &str, url: &str, folder: &str) -> Result<(), String> {
    let dir = tools_dir().ok_or("No tools folder")?;
    let downloads = dir.join("_downloads");
    fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
    let name = url.rsplit('/').next().unwrap_or("download");
    let archive = downloads.join(name);
    download(ctx, tool, url, &archive)?;
    extract(ctx, tool, &archive, &dir.join(folder))
}

#[cfg(target_os = "macos")]
fn brew() -> Option<PathBuf> {
    ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].iter().map(PathBuf::from).find(|p| p.is_file())
}

#[cfg(target_os = "macos")]
fn brew_install(ctx: &Ctx, formulae: &[&str]) -> Result<(), String> {
    let brew = brew().ok_or("On a Mac, FFmpeg comes from Homebrew, and Homebrew isn't installed. Get it from brew.sh, then try again.")?;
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
            let line = line.trim_start_matches("==> ").trim();
            if !line.is_empty() { ctx.emit("Homebrew", line, 0, 0); }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let err = err_log.join().unwrap_or_default();
    if !status.success() {
        return Err(format!("Homebrew could not install {}: {}", formulae.join(" and "), err.trim().lines().last().unwrap_or("unknown error")));
    }
    Ok(())
}

#[cfg(windows)]
fn install(ctx: &Ctx) -> Result<(), String> {
    if locate_tool("ffmpeg").is_none() {
        fetch_and_unpack(ctx, "FFmpeg", "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-gpl-8.1.zip", "ffmpeg")?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn install(ctx: &Ctx) -> Result<(), String> {
    if locate_tool("ffmpeg").is_none() { brew_install(ctx, &["ffmpeg"])?; }
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn install(_ctx: &Ctx) -> Result<(), String> {
    Err("Install FFmpeg with your package manager.".into())
}

/// Download and install FFmpeg. Emits `tools-progress`.
#[tauri::command]
pub async fn install_ffmpeg(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _one = INSTALLING.try_lock().map_err(|_| "FFmpeg is already being installed")?;
        install(&Ctx { app: &app })
    })
    .await
    .map_err(|e| e.to_string())?
}
