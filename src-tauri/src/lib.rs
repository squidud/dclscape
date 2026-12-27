use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
mod tool_install;
mod engine;
mod ion;
mod links;
mod prores;
#[path = "../../native/engine/src/awake.rs"]
mod awake;

/// Puts `bytes` at `path`, whole or not at all: written beside it, then swapped in, so a crash or a
/// full disk never tears the file that was there. `sure`: on the disk itself before the swap. A power
/// cut within a few seconds can leave an empty file otherwise, with the old one gone as well.
fn put_file(path: &Path, bytes: &[u8], sure: bool) -> Result<(), String> {
  use std::io::Write;
  let mut tmp = path.as_os_str().to_owned();
  tmp.push(".part");
  let put = || {
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    if sure { f.sync_all()?; }
    drop(f);
    std::fs::rename(&tmp, path)
  };
  put().map_err(|e| { let _ = std::fs::remove_file(&tmp); e.to_string() })
}

/// The webview's localStorage is not a reliable place for app state: WebView2
/// batches and rate-limits its writes, so state written shortly before the app
/// closes (or an installer replaces it) can be lost. The frontend mirrors its
/// localStorage into this file and restores it on startup.
fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
  Ok(app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("state.json"))
}

#[tauri::command]
fn load_state(app: tauri::AppHandle) -> Result<Option<String>, String> {
  match std::fs::read_to_string(state_path(&app)?) {
    Ok(text) => Ok(Some(text)),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(e) => Err(e.to_string()),
  }
}

#[tauri::command(async)]
fn save_state(app: tauri::AppHandle, text: String) -> Result<(), String> {
  static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
  let _turn = ONE_AT_A_TIME.lock();
  let path = state_path(&app)?;
  if let Some(dir) = path.parent() {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  }
  put_file(&path, text.as_bytes(), true)
}

/// OpenStreetMap data, kept for good: every area downloaded from the public
/// Overpass servers is stored here (one JSON file per area) and never fetched
/// again, so the shared servers are asked as rarely as possible.
fn osm_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
  Ok(app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("osm"))
}
/// a store name: letters, digits, '_', '-', '.', at most 120 characters, no path parts
fn osm_name_ok(name: &str) -> bool {
  !name.is_empty() && name.len() <= 120 && !name.starts_with('.') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
}

#[tauri::command]
fn osm_read(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
  if !osm_name_ok(&name) { return Err("bad name".into()); }
  match std::fs::read_to_string(osm_dir(&app)?.join(&name)) {
    Ok(text) => Ok(Some(text)),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(e) => Err(e.to_string()),
  }
}

#[tauri::command]
fn osm_write(app: tauri::AppHandle, name: String, text: String) -> Result<(), String> {
  if !osm_name_ok(&name) { return Err("bad name".into()); }
  let dir = osm_dir(&app)?;
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  put_file(&dir.join(&name), text.as_bytes(), true)
}

#[tauri::command]
fn osm_names(app: tauri::AppHandle) -> Result<Vec<String>, String> {
  let dir = osm_dir(&app)?;
  let rd = match std::fs::read_dir(&dir) {
    Ok(r) => r,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
    Err(e) => return Err(e.to_string()),
  };
  Ok(rd.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| osm_name_ok(n) && !n.ends_with(".tmp") && !n.ends_with(".part")).collect())
}

/// Write raw bytes to an absolute path chosen by the user in a native dialog.
/// The body is sent as raw bytes (no JSON) so 4K frames stay fast; the path
/// travels in a header.
#[tauri::command]
fn write_file(request: tauri::ipc::Request) -> Result<(), String> {
  let path = request
    .headers()
    .get("x-path")
    .and_then(|v| v.to_str().ok())
    .map(|s| percent_decode(s))
    .ok_or("missing x-path header")?;
  let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
    return Err("expected raw body".into());
  };
  let p = PathBuf::from(path);
  if let Some(parent) = p.parent() {
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
  }
  // projects and whatever takes another file's place; not every big frame of an image sequence
  put_file(&p, bytes, bytes.len() < 4 << 20 || p.exists())
}

/// Read a file the user picked in a native Open dialog (project files), as raw bytes.
#[tauri::command]
fn read_file(path: String) -> Result<tauri::ipc::Response, String> {
  std::fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

/// Only the unfinished files the app writes while it exports: never the user's own.
fn unfinished(p: &str) -> Result<PathBuf, String> {
  if p.ends_with(".part") || p.ends_with(".partial.mp4") { Ok(PathBuf::from(p)) } else { Err("not an unfinished file".into()) }
}

/// One piece of a big file, at a position (x-at). x-fresh starts the file anew. Big videos come
/// over in pieces while they render: one message with the whole file can take the webview down,
/// and what is on disk survives a crash.
#[tauri::command]
fn write_part(request: tauri::ipc::Request) -> Result<(), String> {
  let head = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok());
  let p = unfinished(&percent_decode(head("x-path").ok_or("missing x-path header")?))?;
  let at: u64 = head("x-at").and_then(|v| v.parse().ok()).ok_or("missing x-at header")?;
  let fresh = head("x-fresh") == Some("1");
  let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
    return Err("expected raw body".into());
  };
  put_piece(&p, at, fresh, bytes)
}

fn put_piece(p: &Path, at: u64, fresh: bool, bytes: &[u8]) -> Result<(), String> {
  use std::io::{Seek, SeekFrom, Write};
  if let (true, Some(dir)) = (fresh, p.parent()) {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  }
  let mut f = std::fs::File::options().write(true).create(fresh).truncate(fresh).open(p).map_err(|e| e.to_string())?;
  f.seek(SeekFrom::Start(at)).map_err(|e| e.to_string())?;
  f.write_all(bytes).map_err(|e| e.to_string())
}

/// The unfinished file is complete: give it its real name, once it is on the disk (see put_file).
#[tauri::command(async)]
fn finish_part(part: String, path: String) -> Result<(), String> {
  let part = unfinished(&part)?;
  std::fs::File::options().write(true).open(&part).and_then(|f| f.sync_all()).map_err(|e| e.to_string())?;
  std::fs::rename(part, PathBuf::from(path)).map_err(|e| e.to_string())
}

/// `name`, or `name_2`, `name_3`…: the first for which nothing in `dir` is called that plus one of the endings.
#[tauri::command(async)]
fn free_name(dir: String, name: String, ends: Vec<String>) -> String {
  let dir = PathBuf::from(dir);
  (1..).map(|i| if i == 1 { name.clone() } else { format!("{name}_{i}") }).find(|n| ends.iter().all(|e| !dir.join(format!("{n}{e}")).exists())).unwrap()
}

/// Free bytes on the drive of the temporary folder, where the render engine keeps the map and the prepared frames.
#[tauri::command(async)]
fn temp_space() -> Option<u64> {
  free_on(&std::env::temp_dir())
}

#[cfg(windows)]
fn free_on(dir: &Path) -> Option<u64> {
  use windows::{core::HSTRING, Win32::Storage::FileSystem::GetDiskFreeSpaceExW};
  let mut free = 0u64;
  unsafe { GetDiskFreeSpaceExW(&HSTRING::from(dir.as_os_str()), Some(&mut free), None, None) }.ok().map(|_| free)
}

#[cfg(not(windows))]
fn free_on(dir: &Path) -> Option<u64> {
  df_free(&String::from_utf8(std::process::Command::new("df").arg("-Pk").arg(dir).output().ok()?.stdout).ok()?)
}

/// `df -Pk` gives one line for the drive: name, size, used, available (in KB), percentage, where (names may hold spaces)
#[cfg(any(test, not(windows)))]
fn df_free(text: &str) -> Option<u64> {
  let words: Vec<&str> = text.lines().nth(1)?.split_whitespace().collect();
  let percent = words.iter().position(|w| w.len() > 1 && w.ends_with('%') && w[..w.len() - 1].parse::<u32>().is_ok())?;
  words.get(percent.checked_sub(1)?)?.parse::<u64>().ok().map(|kb| kb * 1024)
}

#[derive(Default)]
struct Awake(Mutex<Option<awake::KeepAwake>>);

/// While a render runs, the computer does not go to sleep by itself. (Not async: it has to end on the thread it began on.)
#[tauri::command]
fn keep_awake(state: tauri::State<Awake>, on: bool) {
  if let Ok(mut a) = state.0.lock() {
    if on != a.is_some() { *a = on.then(awake::KeepAwake::new); }
  }
}

#[tauri::command]
fn drop_part(part: String) -> Result<(), String> {
  std::fs::remove_file(unfinished(&part)?).map_err(|e| e.to_string())
}

fn percent_decode(s: &str) -> String {
  let bytes = s.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' && i + 2 < bytes.len() {
      if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
        out.push(v);
        i += 3;
        continue;
      }
    }
    out.push(bytes[i]);
    i += 1;
  }
  String::from_utf8_lossy(&out).into_owned()
}

/// WebView2's page (renderer) process can die on its own, e.g. the 2026-12-07
/// STATUS_ACCESS_VIOLATION inside msedge.dll. The window then stays open but
/// blank, with nothing to bring it back. Reload the page when that happens; the
/// app restores its state from state.json on load. At most 3 reloads a minute,
/// so a page that crashes straight away can't loop forever.
#[cfg(windows)]
fn reload_on_renderer_crash(window: &tauri::WebviewWindow) {
  use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
  };
  use webview2_com::ProcessFailedEventHandler;
  let app = window.app_handle().clone();
  let started = std::time::Instant::now();
  let result = window.with_webview(move |wv| unsafe {
    let Ok(core) = wv.controller().CoreWebView2() else { return };
    let mut recent: Vec<std::time::Instant> = Vec::new();
    let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
      let (Some(sender), Some(args)) = (sender, args) else { return Ok(()) };
      let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
      args.ProcessFailedKind(&mut kind)?;
      // the whole webview is gone: this window can't be brought back, only the app started again
      // (a dev run can't restart itself; nor does one that crashes right after starting)
      if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
        log::error!("the whole webview exited");
        if !cfg!(debug_assertions) && started.elapsed().as_secs() > 60 {
          app.request_restart();
        }
        return Ok(());
      }
      if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
        return Ok(());
      }
      let now = std::time::Instant::now();
      recent.retain(|t| now.duration_since(*t).as_secs() < 60);
      if recent.len() >= 3 {
        log::error!("webview page crashed again; not reloading (3 reloads in the last minute)");
        return Ok(());
      }
      recent.push(now);
      log::error!("webview page process exited (kind {}); reloading", kind.0);
      sender.Reload()
    }));
    let mut token = 0i64;
    if let Err(e) = core.add_ProcessFailed(&handler, &mut token) {
      log::error!("could not watch for webview crashes: {e}");
    }
  });
  if let Err(e) = result {
    log::error!("could not reach the webview: {e}");
  }
}

/// WKWebView (macOS) denies the web Pointer Lock API unless the app's UI
/// delegate answers WebKit's private `_webViewDidRequestPointerLock:completionHandler:`.
/// wry's delegate doesn't, so FPV's click-to-fly never captured the mouse (the
/// page saw "Pointer lock requires the window to have focus"). Add that method to
/// the delegate's class at runtime and grant every request; the page only asks
/// on a click in a flight view, and Esc releases it as in a browser.
#[cfg(target_os = "macos")]
fn allow_pointer_lock(window: &tauri::WebviewWindow) {
  use block2::Block;
  use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
  use objc2::{msg_send, sel};

  unsafe extern "C-unwind" fn grant(_this: *mut AnyObject, _cmd: Sel, _webview: *mut AnyObject, handler: *mut Block<dyn Fn(Bool)>) {
    if let Some(handler) = unsafe { handler.as_ref() } {
      handler.call((Bool::YES,));
    }
  }
  unsafe extern "C" {
    fn class_addMethod(cls: *const AnyClass, name: Sel, imp: Imp, types: *const std::ffi::c_char) -> Bool;
  }

  let result = window.with_webview(|wv| unsafe {
    let webview = wv.inner() as *mut AnyObject;
    if webview.is_null() { return }
    let delegate: *mut AnyObject = msg_send![webview, UIDelegate];
    let Some(delegate) = delegate.as_ref() else {
      log::error!("webview has no UI delegate; pointer lock stays unavailable");
      return;
    };
    let sel = sel!(_webViewDidRequestPointerLock:completionHandler:);
    let imp: Imp = std::mem::transmute(grant as unsafe extern "C-unwind" fn(_, _, _, _));
    // returns NO if the class already has it (a second window): nothing to do
    class_addMethod(delegate.class(), sel, imp, c"v@:@@?".as_ptr());
    // WebKit caches which delegate methods exist when the delegate is set, so set it again
    let _: () = msg_send![webview, setUIDelegate: delegate];
  });
  if let Err(e) = result {
    log::error!("could not reach the webview: {e}");
  }
}

/// A project file the system handed us (double-click, Open With): kept until
/// the frontend is ready to ask for it, then sent as "open-project" events.
#[derive(Default)]
struct PendingOpen(std::sync::Mutex<Option<String>>);

/// The first argument that is a project file (.dclscape, .dclpack, or a
/// pre-0.6.8 .json project).
fn project_arg<I: IntoIterator<Item = String>>(args: I) -> Option<String> {
  args.into_iter().skip(1).find(|a| {
    let l = a.to_lowercase();
    (l.ends_with(".dclscape") || l.ends_with(".dclpack") || l.ends_with(".json")) && Path::new(a).is_file()
  })
}

#[tauri::command]
fn take_pending_project(state: tauri::State<PendingOpen>) -> Option<String> {
  state.0.lock().ok().and_then(|mut p| p.take())
}

fn hand_over(app: &tauri::AppHandle, path: String) {
  use tauri::Emitter;
  if let Some(state) = app.try_state::<PendingOpen>() {
    if let Ok(mut p) = state.0.lock() { *p = Some(path.clone()); }
  }
  let _ = app.emit("open-project", path);
}

/// "2026-12-26_03-31-07", as auto-saves are dated (autosave.ts)
fn is_stamp(s: &str) -> bool {
  s.len() == 19 && s.bytes().zip(b"0000-00-00_00-00-00").all(|(c, like)| if *like == b'0' { c.is_ascii_digit() } else { c == *like })
}

/// Keep the newest `keep` auto-saves of one project: files `prefix<date>ext` in `dir`. The prefix alone isn't enough:
/// "Chicago-" also begins the auto-saves of a project called "Chicago-night".
#[tauri::command]
fn prune_autosaves(dir: String, prefix: String, ext: String, keep: usize) -> Result<usize, String> {
  let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(&dir)
    .map_err(|e| e.to_string())?
    .filter_map(|e| e.ok())
    .filter(|e| {
      let n = e.file_name().to_string_lossy().to_string();
      n.strip_prefix(prefix.as_str()).and_then(|r| r.strip_suffix(ext.as_str())).is_some_and(is_stamp)
    })
    .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
    .collect();
  files.sort_by(|a, b| b.0.cmp(&a.0));
  let mut removed = 0;
  for (_, p) in files.into_iter().skip(keep) {
    if std::fs::remove_file(p).is_ok() { removed += 1; }
  }
  Ok(removed)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let app = tauri::Builder::default()
    // a second launch (double-clicking another project) opens it in this window
    .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
      if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.set_focus();
      }
      if let Some(path) = project_arg(args) { hand_over(app, path); }
    }))
    .manage(Awake::default())
    .manage(PendingOpen(std::sync::Mutex::new(project_arg(std::env::args()))))
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_process::init())
    .manage(engine::Engine::default())
    .invoke_handler(tauri::generate_handler![take_pending_project, keep_awake, temp_space, free_name, prune_autosaves, write_file, write_part, finish_part, drop_part, read_file, load_state, save_state, osm_read, osm_write, osm_names, tool_install::install_ffmpeg, prores::ffmpeg_available, prores::encode_prores, engine::engine_start, links::open_link, ion::ion_open, ion::ion_answer])
    .setup(|app| {
      tool_install::init_tools_dir(app.handle());
      #[cfg(windows)]
      for w in app.webview_windows().values() {
        reload_on_renderer_crash(w);
      }
      #[cfg(target_os = "macos")]
      for w in app.webview_windows().values() {
        allow_pointer_lock(w);
      }
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application");
  app.run(|_app, _event| {
    if let tauri::RunEvent::Exit = _event {
      engine::stop(&_app.state::<engine::Engine>());
    }
    // macOS hands files over as an event, not as arguments
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Opened { urls } = _event {
      if let Some(path) = urls.into_iter().find_map(|u| u.to_file_path().ok()).map(|p| p.to_string_lossy().to_string()) {
        hand_over(_app, path);
      }
    }
  });
}

#[cfg(test)]
mod part_tests {
  use super::*;
  #[test]
  fn old_autosaves_of_other_projects_stay() {
    let d = std::env::temp_dir().join(format!("dcl_prune_test_{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    let others = ["Chicago-night-2026-12-01_10-00-00.dclscape", "Chicago-2.dclscape", "Chicago-2026-12-01_10-00-00.dclpack", "Chicago.dclscape"];
    for n in others { std::fs::write(d.join(n), b"x").unwrap(); }
    for i in 0..5u64 {
      let p = d.join(format!("Chicago-2026-12-0{}_10-00-00.dclscape", i + 2));
      std::fs::write(&p, b"x").unwrap();
      std::fs::File::options().write(true).open(&p).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000 + i)).unwrap();
    }
    assert_eq!(prune_autosaves(d.to_string_lossy().into(), "Chicago-".into(), ".dclscape".into(), 2), Ok(3));
    let mut left: Vec<String> = std::fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
    left.sort();
    let mut want: Vec<String> = others.iter().map(|s| s.to_string()).chain(["Chicago-2026-12-05_10-00-00.dclscape".into(), "Chicago-2026-12-06_10-00-00.dclscape".into()]).collect();
    want.sort();
    assert_eq!(left, want);
    let _ = std::fs::remove_dir_all(&d);
  }

  #[test]
  fn a_second_render_gets_its_own_name() {
    let d = std::env::temp_dir().join(format!("dcl_free_test_{}", std::process::id()));
    let free = |ends: &[&str]| free_name(d.to_string_lossy().into(), "Shot".into(), ends.iter().map(|s| s.to_string()).collect());
    assert_eq!(free(&[".mov"]), "Shot");
    std::fs::create_dir_all(d.join("Shot_mov_frames")).unwrap();
    std::fs::write(d.join("Shot_2.mov"), b"x").unwrap();
    assert_eq!(free(&[".mp4"]), "Shot");
    assert_eq!(free(&[".mov", "_mov_frames"]), "Shot_3");
    let _ = std::fs::remove_dir_all(&d);
  }

  #[test]
  fn free_space_is_read() {
    assert!(free_on(&std::env::temp_dir()).unwrap() > 1 << 20);
    assert_eq!(free_on(Path::new("/no/such folder")), None);
    let mac = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 971350180 512000000 443000000 54% /System/Volumes/Data\n";
    assert_eq!(df_free(mac), Some(443000000 * 1024));
    assert_eq!(df_free(&mac.replace("/dev/disk3s5", "map auto home 1")), Some(443000000 * 1024));
    assert_eq!(df_free("df: x: No such file\n"), None);
  }
  #[test]
  fn a_file_is_replaced_whole_or_not_at_all() {
    let d = std::env::temp_dir().join(format!("dcl_put_test_{}", std::process::id()));
    std::fs::create_dir_all(d.join("taken.dclscape").join("x")).unwrap();
    let p = d.join("Müller & Co.dclscape");
    for (text, sure) in [("a long first version", true), ("second", true), ("third one", false)] {
      put_file(&p, text.as_bytes(), sure).unwrap();
      assert_eq!(std::fs::read_to_string(&p).unwrap(), text);
    }
    // what cannot be put in place leaves nothing behind
    assert!(put_file(&d.join("taken.dclscape"), b"x", true).is_err());
    assert!(put_file(&d.join("no such folder").join("a"), b"x", true).is_err());
    let mut left: Vec<String> = std::fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    left.sort();
    assert_eq!(left, ["Müller & Co.dclscape", "taken.dclscape"]);
    let _ = std::fs::remove_dir_all(&d);
  }
  #[test]
  fn pieces_land_where_they_belong() {
    let d = std::env::temp_dir().join(format!("dcl_part_test_{}", std::process::id()));
    let part = d.join("shot é.mp4.part");
    let name = part.to_string_lossy().to_string();
    put_piece(&part, 0, true, &[9; 64]).unwrap(); // an older, longer file of the same name
    put_piece(&part, 0, true, b"head").unwrap();
    put_piece(&part, 8, false, b"tail").unwrap();
    put_piece(&part, 4, false, b"body").unwrap(); // out of order, as the video's index is
    let out = d.join("shot é.mp4");
    std::fs::write(&out, b"the last render").unwrap();
    finish_part(name.clone(), out.to_string_lossy().into()).unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), b"headbodytail");
    assert!(!part.exists());
    // never a file that isn't an unfinished one
    assert!(drop_part(out.to_string_lossy().into()).is_err());
    assert!(finish_part(out.to_string_lossy().into(), name).is_err());
    assert!(put_piece(&d.join("gone.part"), 4, false, b"x").is_err());
    let _ = std::fs::remove_dir_all(&d);
  }
}
