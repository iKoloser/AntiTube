//! Archivos de la app: la música vive en Documentos (visible en la app Archivos,
//! «En mi iPhone › AntiTube»); los datos internos, en Documentos/.antitube.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use tauri::{AppHandle, Manager};

pub fn documents(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().document_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

pub fn cache(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_cache_dir().map_err(|error| error.to_string())?.join("streams");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

/// Solo se permiten rutas dentro de Documentos o de la caché de la app.
pub fn checked(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let candidate = PathBuf::from(path);
    if !candidate.is_absolute() || candidate.components().any(|part| matches!(part, Component::ParentDir)) {
        return Err("ruta no permitida".into());
    }
    let allowed = [documents(app)?, cache(app)?];
    if allowed.iter().any(|root| candidate.starts_with(root)) {
        Ok(candidate)
    } else {
        Err("ruta fuera de la app".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paths {
    documents: String,
    cache: String,
}

#[tauri::command]
pub fn fs_paths(app: AppHandle) -> Result<Paths, String> {
    Ok(Paths { documents: documents(&app)?.to_string_lossy().into(), cache: cache(&app)?.to_string_lossy().into() })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    path: String,
    size: u64,
    modified: u64,
    is_dir: bool,
}

fn walk(dir: &Path, depth: usize, out: &mut Vec<Entry>) {
    let Ok(read) = fs::read_dir(dir) else { return };
    for item in read.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let Ok(meta) = item.metadata() else { continue };
        let modified = meta.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|value| value.as_millis() as u64).unwrap_or(0);
        if meta.is_dir() {
            if depth < 4 {
                walk(&item.path(), depth + 1, out);
            }
            continue;
        }
        out.push(Entry { name, path: item.path().to_string_lossy().into(), size: meta.len(), modified, is_dir: false });
    }
}

/// Archivos (no ocultos) de una carpeta y sus subcarpetas.
#[tauri::command]
pub fn fs_list(app: AppHandle, dir: String) -> Result<Vec<Entry>, String> {
    let dir = checked(&app, &dir)?;
    let mut out = Vec::new();
    walk(&dir, 0, &mut out);
    Ok(out)
}

#[tauri::command]
pub fn fs_read_text(app: AppHandle, path: String) -> Result<Option<String>, String> {
    let path = checked(&app, &path)?;
    Ok(fs::read_to_string(path).ok())
}

#[tauri::command]
pub fn fs_write_text(app: AppHandle, path: String, content: String) -> Result<(), String> {
    let path = checked(&app, &path)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temp = path.with_extension("tmp");
    fs::write(&temp, content).map_err(|error| error.to_string())?;
    fs::rename(&temp, &path).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn fs_exists(app: AppHandle, path: String) -> Result<bool, String> {
    Ok(checked(&app, &path)?.exists())
}

#[tauri::command]
pub fn fs_remove(app: AppHandle, path: String) -> Result<(), String> {
    let path = checked(&app, &path)?;
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|error| error.to_string())
    } else if path.exists() {
        fs::remove_file(path).map_err(|error| error.to_string())
    } else {
        Ok(())
    }
}
