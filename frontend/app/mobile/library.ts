/**
 * Biblioteca del iPhone: los archivos de Documentos (app Archivos ›
 * En mi iPhone › AntiTube). Lo que descarga AntiTube guarda además una ficha
 * con título, artista y portada en Documentos/.antitube.
 */

import { invoke } from "./native";

export type Paths = { documents: string; cache: string };
type FileEntry = { name: string; path: string; size: number; modified: number; isDir: boolean };

export type TrackMeta = { title: string; artist: string | null; album: string | null; durationSeconds: number | null; cover: string | null; sourceUrl: string | null; codec: string | null; bitrateKbps: number | null };

export type LibraryTrack = {
  id: string; path: string; filename: string; folder: string; extension: string; kind: "audio" | "video"; size: number; modified: number;
  title: string; artist: string | null; album: string | null; albumArtist: string | null; year: number | null; genre: string | null; trackNumber: number | null;
  durationSeconds: number | null; codec: string | null; bitrateKbps: number | null; sampleRate: number | null; bitsPerSample: number | null;
  lossless: boolean; hasCover: boolean; needsTranscode: boolean; source: "downloads" | "folder" | "file";
};

export type Playlist = { id: string; name: string; tracks: string[]; createdAt: number; updatedAt: number };

const audioTypes: Record<string, string> = { mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", aif: "audio/aiff", aiff: "audio/aiff", caf: "audio/x-caf", flac: "audio/flac", alac: "audio/mp4", opus: "audio/ogg", ogg: "audio/ogg", webm: "audio/webm" };
const videoTypes: Record<string, string> = { mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime" };
const lossless = new Set(["flac", "wav", "aif", "aiff", "alac", "caf"]);

let pathsPromise: Promise<Paths> | null = null;
export function paths(): Promise<Paths> {
  pathsPromise ??= invoke<Paths>("fs_paths");
  return pathsPromise;
}

export async function dataDir(): Promise<string> {
  return `${(await paths()).documents}/.antitube`;
}

export function mimeOf(filename: string): string {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  return audioTypes[extension] ?? videoTypes[extension] ?? "application/octet-stream";
}

export function encodeId(relative: string): string {
  return btoa(unescape(encodeURIComponent(relative))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeId(id: string): string {
  const base = id.replace(/-/g, "+").replace(/_/g, "/");
  return decodeURIComponent(escape(atob(base + "=".repeat((4 - (base.length % 4)) % 4))));
}

/** Nombre de archivo válido: sin barras ni caracteres raros, como mucho 120 letras. */
export function safeName(text: string): string {
  return text.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "AntiTube";
}

async function metaPath(relative: string): Promise<string> {
  return `${await dataDir()}/meta/${encodeId(relative)}.json`;
}

export async function coverPath(relative: string): Promise<string> {
  return `${await dataDir()}/covers/${encodeId(relative)}.jpg`;
}

const metaCache = new Map<string, TrackMeta | null>();

export async function readMeta(relative: string): Promise<TrackMeta | null> {
  if (metaCache.has(relative)) return metaCache.get(relative) ?? null;
  const text = await invoke<string | null>("fs_read_text", { path: await metaPath(relative) }).catch(() => null);
  let meta: TrackMeta | null = null;
  try { meta = text ? JSON.parse(text) as TrackMeta : null; } catch { meta = null; }
  metaCache.set(relative, meta);
  return meta;
}

export async function writeMeta(relative: string, meta: TrackMeta): Promise<void> {
  metaCache.set(relative, meta);
  await invoke("fs_write_text", { path: await metaPath(relative), content: JSON.stringify(meta) });
}

const coverCache = new Map<string, boolean>();
async function hasCoverFile(relative: string): Promise<boolean> {
  if (!coverCache.has(relative)) coverCache.set(relative, await invoke<boolean>("fs_exists", { path: await coverPath(relative) }).catch(() => false));
  return coverCache.get(relative) ?? false;
}

export function forgetCover(relative: string) {
  coverCache.delete(relative);
}

function guessFromName(filename: string): { title: string; artist: string | null } {
  const base = filename.replace(/\.[^.]+$/, "");
  const split = base.split(" - ");
  return split.length >= 2 ? { artist: split[0].trim(), title: split.slice(1).join(" - ").trim() } : { artist: null, title: base };
}

export async function listTracks(): Promise<LibraryTrack[]> {
  const { documents } = await paths();
  const entries = await invoke<FileEntry[]>("fs_list", { dir: documents });
  const tracks: LibraryTrack[] = [];
  for (const entry of entries) {
    const extension = entry.name.split(".").pop()?.toLowerCase() ?? "";
    const kind = extension in videoTypes ? "video" : extension in audioTypes ? "audio" : null;
    if (!kind) continue;
    const relative = entry.path.startsWith(documents) ? entry.path.slice(documents.length).replace(/^\/+/, "") : entry.name;
    const meta = await readMeta(relative);
    const guess = guessFromName(entry.name);
    const folder = relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : "";
    tracks.push({
      id: encodeId(relative),
      path: entry.path,
      filename: entry.name,
      folder: folder ? `${documents}/${folder}` : documents,
      extension,
      kind,
      size: entry.size,
      modified: entry.modified,
      title: meta?.title || guess.title,
      artist: meta?.artist ?? guess.artist,
      album: meta?.album ?? null,
      albumArtist: null,
      year: null,
      genre: null,
      trackNumber: null,
      durationSeconds: meta?.durationSeconds ?? null,
      codec: meta?.codec ?? (extension === "m4a" ? "AAC" : extension.toUpperCase()),
      bitrateKbps: meta?.bitrateKbps ?? null,
      sampleRate: null,
      bitsPerSample: null,
      lossless: lossless.has(extension),
      hasCover: Boolean(meta?.cover) || kind === "video" || await hasCoverFile(relative),
      needsTranscode: false,
      source: meta ? "downloads" : "file"
    });
  }
  return tracks.sort((a, b) => b.modified - a.modified);
}

export async function relativeFromId(id: string): Promise<{ relative: string; full: string }> {
  const relative = decodeId(id);
  if (relative.split("/").includes("..")) throw new Error("Ruta no válida");
  return { relative, full: `${(await paths()).documents}/${relative}` };
}

// ---------------------------------------------------------------- Listas

async function playlistsFile(): Promise<string> {
  return `${await dataDir()}/playlists.json`;
}

export async function loadPlaylists(): Promise<Playlist[]> {
  const text = await invoke<string | null>("fs_read_text", { path: await playlistsFile() }).catch(() => null);
  try { return text ? JSON.parse(text) as Playlist[] : []; } catch { return []; }
}

export async function savePlaylists(playlists: Playlist[]): Promise<void> {
  await invoke("fs_write_text", { path: await playlistsFile(), content: JSON.stringify(playlists) });
}

/** En el iPhone las listas guardan ids (no rutas): sirven igual para la interfaz. */
export function publicPlaylist(playlist: Playlist) {
  return { ...playlist, trackIds: playlist.tracks };
}

export function cleanTracks(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 10_000) : [];
}
