//! Opens a web page in the normal browser: only the sites the app's own credits
//! point to, so nothing shown in the app can start anything else.

use std::process::Command;

const SITES: [&str; 9] = [
    "en.wikipedia.org",
    "commons.wikimedia.org",
    "creativecommons.org",
    "www.openstreetmap.org",
    "github.com",
    // how to get a map key
    "developers.google.com",
    "console.cloud.google.com",
    "cesium.com",
    "ion.cesium.com",
];

fn allowed(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    SITES.contains(&host)
        && url.len() < 2000
        && url
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'\\' | b'<' | b'>' | b'^' | b'|' | b'`'))
}

#[tauri::command]
pub fn open_link(url: String) -> Result<(), String> {
    if !allowed(&url) {
        return Err("This page can't be opened from here".into());
    }
    let mut command = if cfg!(windows) {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else {
        Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" })
    };
    command.arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn only_the_credit_sites() {
        assert!(allowed("https://en.wikipedia.org/wiki/Golden_Gate_Bridge"));
        assert!(allowed("https://commons.wikimedia.org/wiki/File:A_%28b%29,_c.jpg"));
        assert!(allowed("https://creativecommons.org/licenses/by-sa/3.0/de/"));
        assert!(allowed("https://developers.google.com/maps/documentation/tile/get-api-key"));
        assert!(allowed("https://cesium.com/learn/ion/cesium-ion-access-tokens/"));
        assert!(allowed("https://ion.cesium.com/assetdepot/2275207"));
        assert!(allowed("https://console.cloud.google.com/apis/library/tile.googleapis.com"));
        for bad in [
            "http://en.wikipedia.org/",
            "https://en.wikipedia.org.example.com/",
            "https://en.wikipedia.org@example.com/",
            "https://example.com/?https://en.wikipedia.org/",
            "file:///C:/Windows/System32/calc.exe",
            "https://en.wikipedia.org/ & calc",
            "https://en.wikipedia.org/\"x",
            "",
        ] {
            assert!(!allowed(bad), "{bad}");
        }
    }
}
