//! AntiTube para iPhone.
//!
//! En iOS no se puede arrancar el motor de Node (ni yt-dlp ni FFmpeg), así que
//! la app es la misma interfaz del PC conectada por Wi-Fi al AntiTube del PC
//! (Ajustes › Conectar el iPhone). `init.js` decide a qué motor hablar.

use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{Runtime, Url};

const INIT_SCRIPT: &str = include_str!("init.js");

fn is_internal(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "asset" | "about" | "data" | "blob" => true,
        "http" | "https" => matches!(url.host_str(), Some("tauri.localhost" | "localhost")),
        _ => false,
    }
}

/// Inyecta `init.js` en la ventana y manda los enlaces externos a Safari.
fn shell<R: Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new("antitube-shell")
        .js_init_script(INIT_SCRIPT.to_string())
        .on_navigation(|_webview, url| {
            if is_internal(url) {
                return true;
            }
            let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
            false
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(shell())
        .run(tauri::generate_context!())
        .expect("no se pudo iniciar AntiTube");
}
