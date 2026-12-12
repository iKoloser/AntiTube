//! Servidor HTTP local (127.0.0.1) que hace de «motor» para la interfaz.
//!
//! La interfaz de AntiTube habla con un motor por HTTP (`/api/...`). En el
//! iPhone no hay Node, así que:
//! - Cada petición se pasa al motor JS de la propia página (evento
//!   `engine-request`), que responde con `engine_reply`.
//! - El motor JS puede contestar con JSON, con un archivo local o con un
//!   «proxy»: Rust descarga el audio entero a la caché (como hace el motor de
//!   escritorio) y lo sirve con rangos, para que el reproductor pueda saltar.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tiny_http::{Header, Request, Response, StatusCode};

#[derive(Serialize, Clone)]
pub struct EngineRequest {
    id: u64,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Reply {
    #[serde(rename_all = "camelCase")]
    Response { status: u16, #[serde(default)] headers: Vec<(String, String)>, body: Option<String>, body_base64: Option<String> },
    #[serde(rename_all = "camelCase")]
    Proxy { url: String, #[serde(default)] headers: Vec<(String, String)>, key: String, mime: Option<String>, #[serde(default)] warm: bool, #[serde(default)] fresh: bool },
    #[serde(rename_all = "camelCase")]
    File { path: String, mime: Option<String> },
}

struct Pending {
    sender: Sender<Reply>,
    request: EngineRequest,
}

struct State {
    pending: Mutex<HashMap<u64, Pending>>,
    next: AtomicU64,
    ready: AtomicBool,
}

fn state() -> &'static State {
    static STATE: OnceLock<State> = OnceLock::new();
    STATE.get_or_init(|| State { pending: Mutex::new(HashMap::new()), next: AtomicU64::new(1), ready: AtomicBool::new(false) })
}

/// La página ya escucha: se le reenvía lo que estuviera esperando (p. ej. tras recargar).
#[tauri::command]
pub fn engine_ready(app: AppHandle) {
    state().ready.store(true, Ordering::SeqCst);
    let waiting: Vec<EngineRequest> = state().pending.lock().unwrap().values().map(|item| item.request.clone()).collect();
    for request in waiting {
        let _ = app.emit("engine-request", request);
    }
}

#[tauri::command]
pub fn engine_reply(id: u64, reply: Reply) {
    if let Some(pending) = state().pending.lock().unwrap().remove(&id) {
        let _ = pending.sender.send(reply);
    }
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).unwrap_or_else(|_| Header::from_bytes(&b"X-Invalid"[..], &b"1"[..]).unwrap())
}

fn cors(origin: Option<&str>) -> Vec<Header> {
    vec![
        header("Access-Control-Allow-Origin", origin.unwrap_or("*")),
        header("Access-Control-Allow-Credentials", "true"),
        header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS"),
        header("Access-Control-Allow-Headers", "Content-Type, Range"),
        header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges"),
        header("Vary", "Origin"),
    ]
}

fn json(request: Request, origin: Option<&str>, status: u16, message: &str) {
    let body = serde_json::json!({ "error": "Motor", "message": message }).to_string();
    let mut response = Response::from_string(body).with_status_code(StatusCode(status)).with_header(header("Content-Type", "application/json; charset=utf-8"));
    for item in cors(origin) {
        response.add_header(item);
    }
    let _ = request.respond(response);
}

fn parse_range(value: Option<&str>, len: u64) -> Option<(u64, u64)> {
    let spec = value?.trim().strip_prefix("bytes=")?;
    let (start, end) = spec.split_once('-')?;
    if start.is_empty() {
        let suffix: u64 = end.parse().ok()?;
        let suffix = suffix.min(len);
        return Some((len - suffix, len.saturating_sub(1)));
    }
    let start: u64 = start.parse().ok()?;
    let end: u64 = if end.is_empty() { len.saturating_sub(1) } else { end.parse::<u64>().ok()?.min(len.saturating_sub(1)) };
    if start > end || start >= len {
        return None;
    }
    Some((start, end))
}

fn clean_mime(mime: Option<&str>) -> String {
    mime.and_then(|value| value.split(';').next()).map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).unwrap_or_else(|| "application/octet-stream".into())
}

fn serve_file(request: Request, origin: Option<&str>, path: &Path, mime: Option<&str>, range: Option<&str>) {
    let Ok(mut file) = File::open(path) else {
        json(request, origin, 404, "El archivo ya no existe.");
        return;
    };
    let len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let mut headers = cors(origin);
    headers.push(header("Content-Type", &clean_mime(mime)));
    headers.push(header("Accept-Ranges", "bytes"));
    headers.push(header("Cache-Control", "no-store"));
    if range.is_some() {
        match parse_range(range, len) {
            Some((start, end)) => {
                let count = end - start + 1;
                if file.seek(SeekFrom::Start(start)).is_err() {
                    json(request, origin, 500, "No se pudo leer el archivo.");
                    return;
                }
                headers.push(header("Content-Range", &format!("bytes {start}-{end}/{len}")));
                let response = Response::new(StatusCode(206), headers, file.take(count), Some(count as usize), None);
                let _ = request.respond(response);
            }
            None => {
                headers.push(header("Content-Range", &format!("bytes */{len}")));
                let response = Response::new(StatusCode(416), headers, std::io::empty(), Some(0), None);
                let _ = request.respond(response);
            }
        }
        return;
    }
    let response = Response::new(StatusCode(200), headers, file, Some(len as usize), None);
    let _ = request.respond(response);
}

type Slot = Arc<(Mutex<Option<Result<(), String>>>, Condvar)>;

fn inflight() -> &'static Mutex<HashMap<String, Slot>> {
    static INFLIGHT: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
    INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn cached_file(app: &AppHandle, key: &str) -> Option<PathBuf> {
    let path = crate::net::temp_name(&crate::files::cache(app).ok()?, key);
    path.exists().then_some(path)
}

/// Descarga el audio entero a la caché (una sola petición: YouTube rechaza los
/// rangos sueltos) y devuelve la ruta. Si ya se está descargando, espera.
fn ensure_cached(app: &AppHandle, key: &str, url: &str, headers: &[(String, String)], fresh: bool) -> Result<PathBuf, String> {
    let path = crate::net::temp_name(&crate::files::cache(app)?, key);
    if fresh {
        let _ = fs::remove_file(&path);
    }
    if path.exists() {
        return Ok(path);
    }
    let (slot, leader) = {
        let mut map = inflight().lock().unwrap();
        match map.get(key) {
            Some(slot) => (slot.clone(), false),
            None => {
                let slot: Slot = Arc::new((Mutex::new(None), Condvar::new()));
                map.insert(key.to_string(), slot.clone());
                (slot, true)
            }
        }
    };
    if leader {
        let result = crate::net::download_to(url, headers, &path, None, |_, _| {}).map(|_| ());
        *slot.0.lock().unwrap() = Some(result.clone());
        slot.1.notify_all();
        inflight().lock().unwrap().remove(key);
        return result.map(|_| path);
    }
    let mut guard = slot.0.lock().unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(120);
    while guard.is_none() {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err("la descarga tarda demasiado".into());
        }
        guard = slot.1.wait_timeout(guard, left).unwrap().0;
    }
    guard.clone().unwrap().map(|_| path)
}

fn handle(app: AppHandle, mut request: Request) {
    let origin = request.headers().iter().find(|item| item.field.equiv("Origin")).map(|item| item.value.as_str().to_string());
    let origin = origin.as_deref();
    if request.method().as_str() == "OPTIONS" {
        let mut response = Response::empty(StatusCode(204));
        for item in cors(origin) {
            response.add_header(item);
        }
        let _ = request.respond(response);
        return;
    }
    let range = request.headers().iter().find(|item| item.field.equiv("Range")).map(|item| item.value.as_str().to_string());
    let mut body = Vec::new();
    let _ = request.as_reader().take(32 * 1024 * 1024).read_to_end(&mut body);
    let headers: Vec<(String, String)> = request.headers().iter().map(|item| (item.field.as_str().as_str().to_string(), item.value.as_str().to_string())).collect();

    let id = state().next.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::channel();
    let engine_request = EngineRequest {
        id,
        method: request.method().as_str().to_string(),
        url: request.url().to_string(),
        headers,
        body: if body.is_empty() { None } else { Some(B64.encode(&body)) },
    };
    state().pending.lock().unwrap().insert(id, Pending { sender, request: engine_request.clone() });
    if state().ready.load(Ordering::SeqCst) {
        let _ = app.emit("engine-request", engine_request);
    }
    let reply = receiver.recv_timeout(Duration::from_secs(60));
    state().pending.lock().unwrap().remove(&id);
    let Ok(reply) = reply else {
        json(request, origin, 504, "El motor de AntiTube no ha respondido.");
        return;
    };

    match reply {
        Reply::Response { status, headers, body, body_base64 } => {
            let data = match (body, body_base64) {
                (_, Some(encoded)) => B64.decode(encoded).unwrap_or_default(),
                (Some(text), None) => text.into_bytes(),
                (None, None) => Vec::new(),
            };
            let mut all = cors(origin);
            for (name, value) in headers {
                all.push(header(&name, &value));
            }
            let length = data.len();
            let response = Response::new(StatusCode(status), all, std::io::Cursor::new(data), Some(length), None);
            let _ = request.respond(response);
        }
        Reply::File { path, mime } => match crate::files::checked(&app, &path) {
            Ok(path) => serve_file(request, origin, &path, mime.as_deref(), range.as_deref()),
            Err(error) => json(request, origin, 403, &error),
        },
        Reply::Proxy { url, headers, key, mime, warm, fresh } => match ensure_cached(&app, &key, &url, &headers, fresh) {
            Ok(path) if warm => {
                let _ = path;
                let mut response = Response::empty(StatusCode(204));
                for item in cors(origin) {
                    response.add_header(item);
                }
                let _ = request.respond(response);
            }
            Ok(path) => serve_file(request, origin, &path, mime.as_deref(), range.as_deref()),
            Err(error) => json(request, origin, 502, &format!("No se pudo traer el audio: {error}")),
        },
    }
}

/// Borra de la caché lo que tenga más de 3 días o, si ocupa más de 600 MB, lo más antiguo.
pub fn prune_cache(app: &AppHandle) {
    let Ok(dir) = crate::files::cache(app) else { return };
    let Ok(read) = fs::read_dir(&dir) else { return };
    let mut files: Vec<(PathBuf, SystemTime, u64)> = read
        .flatten()
        .filter_map(|item| {
            let meta = item.metadata().ok()?;
            Some((item.path(), meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), meta.len()))
        })
        .collect();
    let now = SystemTime::now();
    files.retain(|(path, modified, _)| {
        let old = now.duration_since(*modified).map(|age| age > Duration::from_secs(3 * 24 * 3600)).unwrap_or(false);
        let partial = path.extension().map(|ext| ext == "part").unwrap_or(false);
        if old || partial {
            let _ = fs::remove_file(path);
            false
        } else {
            true
        }
    });
    files.sort_by_key(|(_, modified, _)| *modified);
    let mut total: u64 = files.iter().map(|(_, _, size)| size).sum();
    for (path, _, size) in files {
        if total <= 600 * 1024 * 1024 {
            break;
        }
        let _ = fs::remove_file(path);
        total = total.saturating_sub(size);
    }
}

pub fn start(app: AppHandle, server: Arc<tiny_http::Server>) {
    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            let app = app.clone();
            std::thread::spawn(move || handle(app, request));
        }
    });
}
