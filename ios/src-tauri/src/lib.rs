//! AntiTube para iPhone, independiente del PC.
//!
//! La interfaz es la misma que la de escritorio. En lugar del motor de Node
//! (que en iOS no puede ejecutarse), el motor va dentro de la propia página
//! (frontend/app/mobile: YouTube.js, SoundCloud, Bandcamp, Audius) y Rust pone
//! lo que el navegador no puede: peticiones sin CORS, un servidor local con
//! rangos para el audio y acceso a Documentos para las descargas.

mod audio;
mod files;
mod net;
mod server;

use std::sync::Arc;

use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{Runtime, Url};

const INIT_SCRIPT: &str = include_str!("init.js");

fn is_internal(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "asset" | "about" | "data" | "blob" => true,
        "http" | "https" => matches!(url.host_str(), Some("tauri.localhost" | "localhost" | "127.0.0.1")),
        _ => false,
    }
}

/// Inyecta `init.js` (con el puerto del motor) y manda los enlaces externos a Safari.
fn shell<R: Runtime>(port: u16) -> TauriPlugin<R> {
    let script = format!("window.__ANTITUBE_API_URL__ = 'http://127.0.0.1:{port}';\n{INIT_SCRIPT}");
    PluginBuilder::new("antitube-shell")
        .js_init_script(script)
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
    // Puerto fijo si está libre (así las pruebas del workflow lo encuentran); si no, uno cualquiera.
    let http = tiny_http::Server::http("127.0.0.1:47900")
        .or_else(|_| tiny_http::Server::http("127.0.0.1:0"))
        .expect("no se pudo abrir el motor local");
    let http = Arc::new(http);
    let port = http.server_addr().to_ip().map(|address| address.port()).unwrap_or(0);

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(shell(port))
        .invoke_handler(tauri::generate_handler![
            server::engine_ready,
            server::engine_reply,
            net::http_request,
            net::download_start,
            net::download_cancel,
            files::fs_paths,
            files::fs_list,
            files::fs_read_text,
            files::fs_write_text,
            files::fs_exists,
            files::fs_remove,
        ])
        .setup(move |app| {
            audio::configure();
            let handle = app.handle().clone();
            server::start(handle.clone(), http.clone());
            std::thread::spawn(move || server::prune_cache(&handle));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("no se pudo iniciar AntiTube");
}
