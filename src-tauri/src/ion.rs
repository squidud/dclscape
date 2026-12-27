//! Cesium ion's own site in a window of its own, with DCLScape pointing at what to press (ion_guide.js): signing up,
//! adding Google's 3D map and handing the access token over. The site can call nothing in the app: Tauri refuses calls
//! from pages that aren't the app's own. All that comes back is the token, in an address that is never loaded.

use tauri::webview::NewWindowResponse;
use tauri::{Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const WINDOW: &str = "cesium";
/// Google's 3D map in Cesium's list; signed-out visitors get the sign-in page first and come back here
const START: &str = "https://ion.cesium.com/assetdepot/2275207";
/// ".invalid" can't exist (RFC 2606), so even an address that slipped through would reach nobody
const HANDOVER: &str = "dclscape.invalid";
/// Cesium's "sign in with …" buttons open these in a small window that reports back to Cesium's page
const SIGN_IN: [&str; 6] = ["ion.cesium.com", "accounts.google.com", "github.com", "www.epicgames.com", "ims.bentley.com", "imsoidc.bentley.com"];

/// the token inside a hand-over address, if it looks like one of Cesium's
fn token_in(url: &Url) -> Option<String> {
    if url.host_str() != Some(HANDOVER) {
        return None;
    }
    let t = url.fragment()?;
    let parts: Vec<&str> = t.split('.').collect();
    let plain = |p: &&str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    (t.len() < 4096 && t.starts_with("eyJ") && parts.len() == 3 && parts.iter().all(plain)).then(|| t.to_string())
}

/// Opens the window, or brings it to the front.
#[tauri::command]
pub async fn ion_open(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(WINDOW) {
        let _ = w.unminimize();
        return w.set_focus().map_err(|e| e.to_string());
    }
    let start = START.parse::<Url>().map_err(|e| e.to_string())?;
    let to_app = app.clone();
    let mut b = WebviewWindowBuilder::new(&app, WINDOW, WebviewUrl::External(start))
        .title("Connect Cesium")
        .inner_size(1180.0, 800.0)
        .min_inner_size(780.0, 600.0)
        .initialization_script(include_str!("ion_guide.js"))
        .on_navigation(move |url| {
            if url.host_str() == Some(HANDOVER) {
                if let Some(t) = token_in(url) {
                    let _ = to_app.emit_to("main", "ion-token", t);
                }
                return false;
            }
            matches!(url.scheme(), "https" | "about" | "blob" | "data")
        })
        .on_new_window(|url, _| {
            let host = url.host_str().unwrap_or("");
            if url.as_str() == "about:blank" || (url.scheme() == "https" && SIGN_IN.contains(&host) && !url.path().starts_with("/legal")) {
                return NewWindowResponse::Allow;
            }
            // help and legal pages: in the normal browser, if they are Cesium's
            let _ = crate::links::open_link(url.to_string());
            NewWindowResponse::Deny
        })
        // the address the user is really at, as a browser would show it
        .on_page_load(|w, at| {
            let _ = w.set_title(&format!("Connect Cesium: {}", at.url().host_str().unwrap_or("")));
        });
    // windows that share a profile must start their browser with the same arguments, or WebView2 refuses the second
    if let Some(args) = app.config().app.windows.first().and_then(|w| w.additional_browser_args.clone()) {
        b = b.additional_browser_args(&args);
    }
    let w = b.build().map_err(|e| e.to_string())?;
    let closed = app.clone();
    w.on_window_event(move |e| {
        if let WindowEvent::Destroyed = e {
            let _ = closed.emit_to("main", "ion-closed", ());
        }
    });
    // DCLScape closing takes this window with it
    if let Some(main) = app.get_webview_window("main") {
        let with = app.clone();
        main.on_window_event(move |e| {
            if let WindowEvent::Destroyed = e {
                if let Some(w) = with.get_webview_window(WINDOW) {
                    let _ = w.destroy();
                }
            }
        });
    }
    Ok(())
}

/// What became of the token: "connected" closes the window, "no-map" goes back to adding the map, and anything else is
/// said beside the copy button.
#[tauri::command]
pub fn ion_answer(app: tauri::AppHandle, answer: String) -> Result<(), String> {
    let Some(w) = app.get_webview_window(WINDOW) else { return Ok(()) };
    let script = match answer.as_str() {
        "connected" => {
            w.destroy().map_err(|e| e.to_string())?;
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.set_focus();
            }
            return Ok(());
        }
        "no-map" => "window.__dclGuide?.noMap()".to_string(),
        text => format!("window.__dclGuide?.again({})", serde_json::to_string(text).map_err(|e| e.to_string())?),
    };
    w.eval(script).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_token_comes_back() {
        let t = |s: &str| token_in(&s.parse().unwrap());
        assert_eq!(t("https://dclscape.invalid/token#eyJhbGci.eyJqdGki.ab-c_1"), Some("eyJhbGci.eyJqdGki.ab-c_1".into()));
        for bad in [
            "https://dclscape.invalid/token",
            "https://dclscape.invalid/token#hello",
            "https://dclscape.invalid/token#eyJa.b",
            "https://dclscape.invalid/token#eyJa.b.c%22);alert(1)",
            "https://ion.cesium.com/token#eyJa.b.c",
            "https://dclscape.invalid.example.com/token#eyJa.b.c",
        ] {
            assert_eq!(t(bad), None, "{bad}");
        }
    }
}
