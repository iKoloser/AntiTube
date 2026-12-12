//! Peticiones HTTP hechas desde Rust: sin CORS y con las cabeceras que hagan falta
//! (User-Agent de cada cliente de YouTube, etc.). La interfaz las usa a través
//! del motor JS (YouTube.js, SoundCloud…).

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(15))
            .timeout_read(Duration::from_secs(60))
            .redirects(8)
            .build()
    })
}

/// Cabeceras que no se reenvían: las pone ureq o no tienen sentido fuera del navegador.
fn skip_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host" | "content-length" | "accept-encoding" | "connection" | "transfer-encoding"
    )
}

pub fn request(method: &str, url: &str, headers: &[(String, String)]) -> ureq::Request {
    let mut req = agent().request(method, url);
    for (name, value) in headers {
        if !skip_header(name) {
            req = req.set(name, value);
        }
    }
    req
}

/// Hace la petición y devuelve la respuesta aunque sea 4xx/5xx.
pub fn call(req: ureq::Request, body: Option<&[u8]>) -> Result<ureq::Response, String> {
    let result = match body {
        Some(bytes) => req.send_bytes(bytes),
        None => req.call(),
    };
    match result {
        Ok(response) => Ok(response),
        Err(ureq::Error::Status(_, response)) => Ok(response),
        Err(error) => Err(error.to_string()),
    }
}

#[derive(Serialize)]
pub struct HttpReply {
    status: u16,
    url: String,
    headers: Vec<(String, String)>,
    body: String,
}

/// `fetch` para el motor JS: el cuerpo va y vuelve en base64.
#[tauri::command]
pub async fn http_request(method: String, url: String, headers: Vec<(String, String)>, body: Option<String>) -> Result<HttpReply, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = match body {
            Some(text) => Some(B64.decode(text).map_err(|error| error.to_string())?),
            None => None,
        };
        let response = call(request(&method, &url, &headers), bytes.as_deref())?;
        let status = response.status();
        let final_url = response.get_url().to_string();
        let mut out_headers = Vec::new();
        for name in response.headers_names() {
            if let Some(value) = response.header(&name) {
                out_headers.push((name.clone(), value.to_string()));
            }
        }
        let mut data = Vec::new();
        response.into_reader().take(64 * 1024 * 1024).read_to_end(&mut data).map_err(|error| error.to_string())?;
        Ok(HttpReply { status, url: final_url, headers: out_headers, body: B64.encode(data) })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Descarga `url` a `dest` (a través de un .part). Llama a `progress(recibido, total)`.
pub fn download_to(url: &str, headers: &[(String, String)], dest: &Path, cancel: Option<&AtomicBool>, mut progress: impl FnMut(u64, Option<u64>)) -> Result<u64, String> {
    let response = call(request("GET", url, headers), None)?;
    let status = response.status();
    if status >= 400 {
        return Err(format!("la plataforma respondió {status}"));
    }
    let total = response.header("Content-Length").and_then(|value| value.parse::<u64>().ok());
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let part = dest.with_extension(format!("{}.part", dest.extension().and_then(|ext| ext.to_str()).unwrap_or("bin")));
    let mut file = File::create(&part).map_err(|error| error.to_string())?;
    let mut reader = response.into_reader();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut received = 0u64;
    let mut last = Instant::now();
    loop {
        if cancel.map(|flag| flag.load(Ordering::Relaxed)).unwrap_or(false) {
            drop(file);
            let _ = fs::remove_file(&part);
            return Err("cancelada".into());
        }
        let read = reader.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        received += read as u64;
        if last.elapsed() > Duration::from_millis(250) {
            progress(received, total);
            last = Instant::now();
        }
    }
    file.flush().map_err(|error| error.to_string())?;
    drop(file);
    if let Some(total) = total {
        if received < total {
            let _ = fs::remove_file(&part);
            return Err(format!("descarga incompleta ({received} de {total} bytes)"));
        }
    }
    fs::rename(&part, dest).map_err(|error| error.to_string())?;
    progress(received, total.or(Some(received)));
    Ok(received)
}

fn cancels() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static CANCELS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    job_id: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    /// Ruta absoluta de destino (dentro de Documentos).
    dest: String,
    /// Si la canción ya está en la caché del streaming, se copia de ahí.
    #[serde(default)]
    cache_key: Option<String>,
    /// Streaming segmentado (HLS): trozos que se bajan en orden y se juntan en un archivo.
    #[serde(default)]
    parts: Vec<String>,
}

/// Baja los trozos de un HLS uno tras otro y los junta (MP4 fragmentado o MP3).
fn download_parts(parts: &[String], headers: &[(String, String)], dest: &Path, cancel: &AtomicBool, mut progress: impl FnMut(u64, Option<u64>)) -> Result<u64, String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let part = dest.with_extension("hls.part");
    let mut file = File::create(&part).map_err(|error| error.to_string())?;
    let mut received = 0u64;
    let total = parts.len() as u64;
    for (index, url) in parts.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            drop(file);
            let _ = fs::remove_file(&part);
            return Err("cancelada".into());
        }
        let response = call(request("GET", url, headers), None)?;
        if response.status() >= 400 {
            drop(file);
            let _ = fs::remove_file(&part);
            return Err(format!("un trozo respondió {}", response.status()));
        }
        let mut data = Vec::new();
        response.into_reader().take(64 * 1024 * 1024).read_to_end(&mut data).map_err(|error| error.to_string())?;
        file.write_all(&data).map_err(|error| error.to_string())?;
        received += data.len() as u64;
        // El total es aproximado: trozos hechos × tamaño medio.
        let done = index as u64 + 1;
        progress(received, Some(received * total / done));
    }
    file.flush().map_err(|error| error.to_string())?;
    drop(file);
    fs::rename(&part, dest).map_err(|error| error.to_string())?;
    Ok(received)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadEvent {
    job_id: String,
    received: u64,
    total: Option<u64>,
    done: bool,
    error: Option<String>,
}

/// Descarga en segundo plano; avisa con eventos `download-progress`.
#[tauri::command]
pub fn download_start(app: AppHandle, request: DownloadRequest) -> Result<(), String> {
    let dest = crate::files::checked(&app, &request.dest)?;
    let flag = Arc::new(AtomicBool::new(false));
    cancels().lock().unwrap().insert(request.job_id.clone(), flag.clone());
    std::thread::spawn(move || {
        let job_id = request.job_id.clone();
        let emit = |received: u64, total: Option<u64>, done: bool, error: Option<String>| {
            let _ = app.emit("download-progress", DownloadEvent { job_id: job_id.clone(), received, total, done, error });
        };
        let cached = request.cache_key.as_deref().and_then(|key| crate::server::cached_file(&app, key));
        let result = match cached {
            Some(source) => fs::copy(&source, &dest).map_err(|error| error.to_string()),
            None if !request.parts.is_empty() => download_parts(&request.parts, &request.headers, &dest, &flag, |received, total| emit(received, total, false, None)),
            None => download_to(&request.url, &request.headers, &dest, Some(&flag), |received, total| emit(received, total, false, None)),
        };
        cancels().lock().unwrap().remove(&job_id);
        match result {
            Ok(size) => emit(size, Some(size), true, None),
            Err(error) => emit(0, None, true, Some(error)),
        }
    });
    Ok(())
}

#[tauri::command]
pub fn download_cancel(job_id: String) {
    if let Some(flag) = cancels().lock().unwrap().get(&job_id) {
        flag.store(true, Ordering::Relaxed);
    }
}

pub fn temp_name(base: &Path, key: &str) -> PathBuf {
    let safe: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).take(120).collect();
    base.join(format!("{safe}.bin"))
}
