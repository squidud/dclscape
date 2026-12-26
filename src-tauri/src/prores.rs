//! MOV export: the app writes the frames as PNGs into a folder, and FFmpeg encodes
//! them as Apple ProRes (422 HQ for the picture, 4444 with alpha for the labels pass).
//! Browsers can't encode ProRes, so this runs FFmpeg (found or installed by the
//! scan tools' installer).

use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use crate::tool_install::locate_tool;

/// Whether FFmpeg is available for MOV export.
#[tauri::command]
pub fn ffmpeg_available() -> bool {
    locate_tool("ffmpeg").is_some()
}

/// Encode `frames_dir/<pattern>` (a printf-style PNG sequence, e.g. `shot.%05d.png`)
/// at `fps` into `out` as ProRes: 4444 with alpha when `alpha`, else 422 HQ.
/// `rec709` tags the colour as Rec.709 (off for log). The frames folder is removed
/// once the file is written.
#[tauri::command]
pub async fn encode_prores(frames_dir: PathBuf, pattern: String, start: u32, fps: f64, out: PathBuf, alpha: bool, rec709: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || encode(&frames_dir, &pattern, start, fps, &out, alpha, rec709))
        .await
        .map_err(|e| e.to_string())?
}

/// The frames as FFmpeg wants them: a "%" in the folder's own name is written twice, or it is taken for a number's place.
fn sequence(frames_dir: &std::path::Path, pattern: &str) -> PathBuf {
    PathBuf::from(frames_dir.to_string_lossy().replace('%', "%%")).join(pattern)
}

pub(crate) fn encode(frames_dir: &std::path::Path, pattern: &str, start: u32, fps: f64, out: &std::path::Path, alpha: bool, rec709: bool) -> Result<(), String> {
    let ffmpeg = locate_tool("ffmpeg").ok_or("MOV export needs FFmpeg, and it isn't installed.")?;
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y").arg("-hide_banner").arg("-loglevel").arg("error")
        .arg("-framerate").arg(format!("{fps}"))
        .arg("-start_number").arg(start.to_string())
        .arg("-i").arg(sequence(frames_dir, pattern))
        .arg("-c:v").arg("prores_ks")
        .arg("-vendor").arg("apl0");
    if alpha {
        cmd.args(["-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16"]);
    } else {
        cmd.args(["-profile:v", "3", "-pix_fmt", "yuv422p10le"]);
    }
    if rec709 {
        // PNG is RGB: convert with the Rec.709 matrix and say so in the file. The frames have to carry the
        // tags too (setparams): a recent FFmpeg writes theirs, not the options' (macOS canvas PNGs say sRGB)
        cmd.args(["-vf", "scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"]);
    } else {
        cmd.args(["-vf", "scale=out_color_matrix=bt709:out_range=tv", "-colorspace", "bt709"]);
    }
    cmd.arg(out).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let res = cmd.output().map_err(|e| format!("Could not run FFmpeg ({e})"))?;
    if !res.status.success() {
        let err = String::from_utf8_lossy(&res.stderr);
        return Err(format!("FFmpeg could not write the MOV: {}. Nothing is lost: the rendered frames are in {}", err.trim().lines().last().unwrap_or("unknown error"), frames_dir.display()));
    }
    let _ = fs::remove_dir_all(frames_dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// a 4-frame RGBA PNG sequence through both profiles (needs FFmpeg on this machine)
    #[test]
    fn encodes_both_profiles() {
        if locate_tool("ffmpeg").is_none() { return; }
        let base = std::env::temp_dir().join(format!("dcl_prores 100% test_{}", std::process::id()));
        for (alpha, name) in [(false, "pic"), (true, "labels")] {
            let dir = base.join(format!("{name}_frames"));
            fs::create_dir_all(&dir).unwrap();
            for f in 0..4u32 {
                let st = Command::new(locate_tool("ffmpeg").unwrap())
                    .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red@0.5:s=64x36,format=rgba,setparams=color_primaries=bt709:color_trc=iec61966-2-1", "-frames:v", "1"])
                    .arg(dir.join(format!("{name}.{f:05}.png")))
                    .status().unwrap();
                assert!(st.success());
            }
            let out = base.join(format!("{name}.mov"));
            encode(&dir, &format!("{name}.%05d.png"), 0, 24.0, &out, alpha, true).unwrap();
            // tagged Rec.709 (1, 1, 1 in the colr atom), though the PNGs say sRGB (transfer 13), as macOS canvas ones do
            let mov = fs::read(&out).unwrap();
            let at = mov.windows(8).position(|b| b == b"colrnclc").expect("no colour tags") + 8;
            assert_eq!(mov[at..at + 6], [0, 1, 0, 1, 0, 1]);
            assert!(!dir.exists());
        }
        let _ = fs::remove_dir_all(&base);
    }
}
