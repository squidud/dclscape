use std::{
    collections::HashMap,
    fs::{self, File},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State, ipc::Response};

const MAX_MEDIA: usize = 300;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureReport {
    registered_views: usize,
    warnings: Vec<String>,
    trainer: String,
}

fn inspect_views(images_txt: &str, input_count: usize) -> Result<CaptureReport, String> {
    let views: Vec<_> = images_txt
        .lines()
        .filter(|line| !line.starts_with('#'))
        .step_by(2)
        .filter_map(|line| {
            let fields: Vec<_> = line.split_whitespace().take(9).collect();
            if fields.len() != 9 {
                return None;
            }
            let [w, x, y, z] = [
                fields[1].parse::<f64>().ok()?,
                fields[2].parse::<f64>().ok()?,
                fields[3].parse::<f64>().ok()?,
                fields[4].parse::<f64>().ok()?,
            ];
            Some([
                2.0 * (x * z - w * y),
                2.0 * (y * z + w * x),
                1.0 - 2.0 * (x * x + y * y),
            ])
        })
        .collect();
    if views.len() < 5 || views.len() * 2 < input_count {
        return Err(format!(
            "Only {} of {input_count} views aligned. Add sharper photos with more overlap and several angles.",
            views.len()
        ));
    }
    let mut warnings = Vec::new();
    if views.len() * 4 < input_count * 3 {
        warnings.push(format!(
            "{} of {input_count} views aligned. Check the scan for gaps.",
            views.len()
        ));
    }
    let same_angle = views
        .iter()
        .all(|v| views[0].iter().zip(v).map(|(a, b)| a * b).sum::<f64>() > 0.978);
    if same_angle {
        warnings.push("The aligned cameras point in almost the same direction. Add side views if the scan has gaps.".into());
    }
    Ok(CaptureReport {
        registered_views: views.len(),
        warnings,
        trainer: String::new(),
    })
}

/// The app's own tools folder (…/com.dclscape.app/tools). Unzipped COLMAP,
/// OpenSplat or Brush releases dropped in here are found without touching PATH.
static TOOLS_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init_tools_dir(app: &AppHandle) {
    if let Ok(dir) = app.path().app_local_data_dir() {
        let tools = dir.join("tools");
        let _ = fs::create_dir_all(&tools);
        let _ = TOOLS_DIR.set(tools);
    }
}

pub(crate) fn tools_dir() -> Option<PathBuf> {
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

fn capture_tool(program: &str) -> PathBuf {
    locate_tool(program).unwrap_or_else(|| {
        PathBuf::from(if cfg!(windows) {
            format!("{program}.exe")
        } else {
            program.to_owned()
        })
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureTools {
    colmap: bool,
    opensplat: bool,
    brush: bool,
    ffmpeg: bool,
    tools_dir: String,
}

/// Which of the scan tools this machine has, for the Create Splat panel.
#[tauri::command]
pub fn capture_tools() -> CaptureTools {
    CaptureTools {
        colmap: locate_tool("colmap").is_some(),
        opensplat: locate_tool("opensplat").is_some(),
        brush: locate_tool("brush_app").is_some(),
        ffmpeg: locate_tool("ffmpeg").is_some(),
        tools_dir: TOOLS_DIR
            .get()
            .map(|d| d.display().to_string())
            .unwrap_or_default(),
    }
}

/// Show the tools folder in the system file browser.
#[tauri::command]
pub fn open_tools_folder() -> Result<(), String> {
    let dir = TOOLS_DIR.get().ok_or("No tools folder")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let program = if cfg!(windows) {
        "explorer"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    Command::new(program)
        .arg(dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[derive(Default)]
pub struct CaptureJobs(Mutex<HashMap<String, Arc<AtomicBool>>>);

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

fn capture_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err("Invalid scan identifier".into());
    }
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("captures")
        .join(id))
}

fn media_ext(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

#[tauri::command]
pub async fn read_capture(app: AppHandle, id: String) -> Result<Response, String> {
    let path = capture_path(&app, &id)?.join("scene.ply");
    tauri::async_runtime::spawn_blocking(move || {
        fs::read(path)
            .map(Response::new)
            .map_err(|e| format!("Scan file unavailable: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn store_capture(app: AppHandle, request: tauri::ipc::Request) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-capture-id")
        .and_then(|v| v.to_str().ok())
        .ok_or("Missing scan identifier")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary PLY data".into());
    };
    if !(bytes.starts_with(b"ply\n") || bytes.starts_with(b"ply\r\n")) {
        return Err("Invalid PLY scan".into());
    }
    let directory = capture_path(&app, id)?;
    fs::create_dir(&directory)
        .or_else(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                fs::create_dir_all(&directory)
            } else {
                Err(e)
            }
        })
        .map_err(|e| e.to_string())?;
    let temporary = directory.join("archive.ply");
    fs::write(&temporary, bytes)
        .and_then(|_| fs::rename(temporary, directory.join("scene.ply")))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn import_capture(app: AppHandle, id: String, path: PathBuf) -> Result<(), String> {
    let destination = capture_path(&app, &id)?;
    if !path.is_absolute() || media_ext(&path) != "ply" {
        return Err("Choose a Gaussian .ply file".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        fs::create_dir_all(&destination)?;
        let temporary = destination.join("import.ply");
        fs::copy(path, &temporary)?;
        fs::rename(temporary, destination.join("scene.ply"))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cancel_capture(jobs: State<'_, CaptureJobs>, id: String) -> Result<(), String> {
    if let Some(flag) = jobs.0.lock().map_err(|e| e.to_string())?.get(&id) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

struct Job<'a> {
    app: &'a AppHandle,
    id: &'a str,
    directory: &'a Path,
    cancelled: &'a AtomicBool,
}

impl Job<'_> {
    fn stage(&self, label: &str) {
        let _ = self.app.emit("capture-stage", (self.id, label));
    }

    fn check(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Relaxed) {
            Err("Scan cancelled".into())
        } else {
            Ok(())
        }
    }

    fn execute(&self, program: &str, args: &[&std::ffi::OsStr]) -> Result<(), String> {
        self.check()?;
        let log_path = self.directory.join(format!("{program}.log"));
        let log = File::create(&log_path).map_err(|e| e.to_string())?;
        let stderr = log.try_clone().map_err(|e| e.to_string())?;
        let mut command = Command::new(capture_tool(program));
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(log)
            .stderr(stderr);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command.spawn().map_err(|e| {
            format!("Could not launch {program}. Use Install scan tools in Splats → Create Splat from Photos. {e}")
        })?;
        loop {
            if self.check().is_err() {
                let _ = child.kill();
                let _ = child.wait();
                return self.check();
            }
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                if status.success() {
                    return Ok(());
                }
                let log = fs::read_to_string(&log_path).unwrap_or_default();
                let tail = log
                    .lines()
                    .rev()
                    .take(8)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                return Err(format!("{program} exited with {status}. {tail}"));
            }
            thread::sleep(Duration::from_millis(200));
        }
    }

    fn train(&self, media: Vec<PathBuf>, iterations: u32) -> Result<CaptureReport, String> {
        use std::ffi::OsStr as Arg;
        let images = self.directory.join("images");
        let sparse = self.directory.join("sparse");
        let database = self.directory.join("capture.db");
        fs::create_dir_all(&images)
            .and_then(|_| fs::create_dir_all(&sparse))
            .map_err(|e| e.to_string())?;
        self.stage("Preparing capture media");
        for (index, source) in media.iter().enumerate() {
            self.check()?;
            let ext = media_ext(source);
            if !source.is_absolute() || !source.is_file() {
                return Err("A selected media file is unavailable".into());
            }
            match ext.as_str() {
                "jpg" | "jpeg" | "png" | "webp" | "tif" | "tiff" | "bmp" => {
                    fs::copy(source, images.join(format!("photo-{index:04}.{ext}")))
                        .map_err(|e| e.to_string())?;
                }
                "mp4" | "mov" | "m4v" | "mkv" | "webm" | "heic" | "heif" => {
                    let is_photo = ext == "heic" || ext == "heif";
                    let output = images.join(format!("capture-{index:04}-%04d.jpg"));
                    self.execute(
                        "ffmpeg",
                        &[
                            Arg::new("-nostdin"),
                            Arg::new("-i"),
                            source.as_os_str(),
                            Arg::new("-vf"),
                            Arg::new(if is_photo {
                                "scale='min(2400,iw)':-2"
                            } else {
                                "fps=2,scale='min(2400,iw)':-2,mpdecimate"
                            }),
                            Arg::new("-fps_mode"),
                            Arg::new("vfr"),
                            Arg::new("-frames:v"),
                            Arg::new(if is_photo { "1" } else { "120" }),
                            Arg::new("-q:v"),
                            Arg::new("2"),
                            output.as_os_str(),
                        ],
                    )?;
                }
                _ => return Err(format!("Unsupported media type: {ext}")),
            }
        }
        let count = fs::read_dir(&images).map_err(|e| e.to_string())?.count();
        if !(5..=MAX_MEDIA).contains(&count) {
            return Err(format!(
                "Use 5 to {MAX_MEDIA} overlapping images or extracted video frames. Found {count}."
            ));
        }
        self.stage("Checking image sharpness");
        let mut warnings = Vec::new();
        // Sample across the capture rather than re-decode every image before COLMAP.
        let mut files: Vec<_> = fs::read_dir(&images)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .collect();
        files.sort();
        let mut checked = 0;
        let mut blurry = 0;
        for path in files.iter().step_by((count / 6).max(1)).take(7) {
            self.check()?;
            if self
                .execute(
                    "ffmpeg",
                    &[
                        Arg::new("-nostdin"),
                        Arg::new("-i"),
                        path.as_os_str(),
                        Arg::new("-vf"),
                        Arg::new("scale=640:-2,blurdetect"),
                        Arg::new("-frames:v"),
                        Arg::new("1"),
                        Arg::new("-f"),
                        Arg::new("null"),
                        Arg::new("-"),
                    ],
                )
                .is_err()
            {
                break;
            }
            let log = fs::read_to_string(self.directory.join("ffmpeg.log")).unwrap_or_default();
            if let Some(value) = log.lines().find_map(|line| {
                line.rsplit_once("blur mean:")
                    .and_then(|(_, v)| v.trim().parse::<f64>().ok())
            }) {
                checked += 1;
                if value > 10.0 {
                    blurry += 1;
                }
            }
        }
        if blurry > 0 {
            let warning = format!("{blurry} of {checked} sampled frames may be blurry.");
            self.stage(&warning);
            warnings.push(warning);
        }
        self.stage("Finding image features");
        self.execute(
            "colmap",
            &[
                Arg::new("feature_extractor"),
                Arg::new("--database_path"),
                database.as_os_str(),
                Arg::new("--image_path"),
                images.as_os_str(),
                Arg::new("--FeatureExtraction.use_gpu"),
                Arg::new("0"),
            ],
        )?;
        self.stage("Matching camera views");
        self.execute(
            "colmap",
            &[
                Arg::new("exhaustive_matcher"),
                Arg::new("--database_path"),
                database.as_os_str(),
                Arg::new("--FeatureMatching.use_gpu"),
                Arg::new("0"),
            ],
        )?;
        self.stage("Reconstructing camera positions");
        self.execute(
            "colmap",
            &[
                Arg::new("mapper"),
                Arg::new("--database_path"),
                database.as_os_str(),
                Arg::new("--image_path"),
                images.as_os_str(),
                Arg::new("--output_path"),
                sparse.as_os_str(),
            ],
        )?;
        let model = sparse.join("0");
        if !model.join("points3D.bin").is_file() {
            return Err("The views did not form a 3D model. Use more overlapping views with visible texture.".into());
        }
        self.stage("Checking overlap and camera angles");
        let report_dir = self.directory.join("report");
        fs::create_dir(&report_dir).map_err(|e| e.to_string())?;
        self.execute(
            "colmap",
            &[
                Arg::new("model_converter"),
                Arg::new("--input_path"),
                model.as_os_str(),
                Arg::new("--output_path"),
                report_dir.as_os_str(),
                Arg::new("--output_type"),
                Arg::new("TXT"),
            ],
        )?;
        let views = fs::read_to_string(report_dir.join("images.txt")).map_err(|e| e.to_string())?;
        let mut report = inspect_views(&views, count)?;
        report.warnings.extend(warnings);
        self.stage("Training Gaussian splat");
        let steps = iterations.to_string();
        let output = if capture_tool("opensplat").is_file() {
            let output = self.directory.join("training.ply");
            self.execute(
                "opensplat",
                &[
                    self.directory.as_os_str(),
                    Arg::new("--center"),
                    Arg::new("-n"),
                    Arg::new(&steps),
                    Arg::new("-o"),
                    output.as_os_str(),
                ],
            )?;
            report.trainer = "COLMAP + OpenSplat".into();
            output
        } else {
            let output = self.directory.join("brush-export");
            fs::create_dir(&output).map_err(|e| e.to_string())?;
            self.execute(
                "brush_app",
                &[
                    self.directory.as_os_str(),
                    Arg::new("--total-steps"),
                    Arg::new(&steps),
                    Arg::new("--export-path"),
                    output.as_os_str(),
                    Arg::new("--export-every"),
                    Arg::new(&steps),
                    Arg::new("--export-name"),
                    Arg::new("training_{iter}.ply"),
                ],
            )?;
            report.trainer = "COLMAP + Brush".into();
            fs::read_dir(output)
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .map(|e| e.path())
                .filter(|p| media_ext(p) == "ply")
                .max_by_key(|p| fs::metadata(p).and_then(|m| m.modified()).ok())
                .ok_or("Brush finished without exporting a PLY")?
        };
        self.check()?;
        fs::rename(output, self.directory.join("scene.ply")).map_err(|e| e.to_string())?;
        Ok(report)
    }
}

#[tauri::command]
pub async fn train_capture(
    app: AppHandle,
    id: String,
    media: Vec<PathBuf>,
    iterations: Option<u32>,
) -> Result<CaptureReport, String> {
    let directory = capture_path(&app, &id)?;
    if media.is_empty() || media.len() > MAX_MEDIA {
        return Err("Select photos or video for this scan".into());
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let jobs = app.state::<CaptureJobs>();
        let mut jobs = jobs.0.lock().map_err(|e| e.to_string())?;
        if jobs.contains_key(&id) {
            return Err("This scan is already running".into());
        }
        jobs.insert(id.clone(), Arc::clone(&cancelled));
    }
    let worker_app = app.clone();
    let worker_id = id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        if let Some(parent) = directory.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::create_dir(&directory).map_err(|e| e.to_string())?;
        Job {
            app: &worker_app,
            id: &worker_id,
            directory: &directory,
            cancelled: &cancelled,
        }
        .train(media, iterations.unwrap_or(7000).clamp(150, 30000))
    })
    .await;
    app.state::<CaptureJobs>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&id);
    result.map_err(|e| e.to_string())?
}
