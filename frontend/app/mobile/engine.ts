/**
 * Motor de AntiTube dentro del iPhone.
 *
 * La interfaz habla con «el motor» por HTTP (`/api/...`), igual que en el PC.
 * En el iPhone esas peticiones llegan a un servidor local de Rust, que las pasa
 * aquí (evento `engine-request`). Cada ruta contesta con JSON, con un archivo
 * de Documentos o con un «proxy» (Rust descarga el audio a la caché y lo sirve
 * con rangos, para poder saltar a cualquier segundo).
 */

import { clearFinished, enqueue, getJob, getMaxConcurrent, jobAction, listJobs, publicJob, setMaxConcurrent } from "./jobs";
import { cleanTracks, coverPath, listTracks, loadPlaylists, mimeOf, paths, publicPlaylist, readMeta, relativeFromId, savePlaylists, type Playlist } from "./library";
import { fromBase64, invoke, listen, textToBase64 } from "./native";
import { looksLikePlaylist, maxPlaylistItems, metadata, resolveDirect, searchProviders, warmup, youtubeVideoId, type Provider } from "./sources";

type EngineRequest = { id: number; method: string; url: string; headers: Array<[string, string]>; body: string | null };

type Reply =
  | { kind: "response"; status: number; headers: Array<[string, string]>; body?: string; bodyBase64?: string }
  | { kind: "proxy"; url: string; headers: Array<[string, string]>; key: string; mime: string | null; warm: boolean; fresh: boolean }
  | { kind: "file"; path: string; mime: string | null };

type Ctx = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> };

const json = (status: number, data: unknown): Reply => ({ kind: "response", status, headers: [["Content-Type", "application/json; charset=utf-8"]], bodyBase64: textToBase64(JSON.stringify(data)) });
const fail = (status: number, message: string, error = "Error"): Reply => json(status, { error, message });
const redirect = (location: string): Reply => ({ kind: "response", status: 302, headers: [["Location", location]] });
const empty = (): Reply => ({ kind: "response", status: 204, headers: [] });

const libraryLocation = "Archivos › En mi iPhone › AntiTube";

// ---------------------------------------------------------------- URLs

function platformFromDomain(hostname: string, pathname: string): string {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtube.com" || host === "youtu.be" || host.endsWith(".youtube.com")) return "YouTube";
  if (host === "soundcloud.com" || host.endsWith(".soundcloud.com")) return "SoundCloud";
  if (host === "bandcamp.com" || host.endsWith(".bandcamp.com") || /\/track\/|\/album\//.test(pathname)) return "Bandcamp";
  if (host === "audius.co") return "Audius";
  return "Sitio web no identificado";
}

function analyzeUrl(value: unknown): { url: string; domain: string; platform: string; videoOnly: boolean } | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const domain = parsed.hostname.toLowerCase().replace(/^www\./, "");
    return { url: parsed.toString(), domain, platform: platformFromDomain(domain, parsed.pathname), videoOnly: false };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Rutas

async function search(ctx: Ctx): Promise<Reply> {
  const query = typeof ctx.body.query === "string" ? ctx.body.query.trim().slice(0, 200) : "";
  const requested = Array.isArray(ctx.body.providers) ? ctx.body.providers : [ctx.body.provider ?? "youtube"];
  const providers = requested.filter((value): value is Provider => typeof value === "string" && value in searchProviders);
  const limit = Math.min(30, Math.max(1, Number(ctx.body.limit) || 12));
  if (!query || providers.length === 0) return fail(400, "Escribe qué quieres buscar.", "Búsqueda vacía");
  const timings: number[] = [];
  const settled = await Promise.allSettled(providers.map(async (provider, index) => {
    const started = Date.now();
    try { return await searchProviders[provider].search(query, limit); } finally { timings[index] = Date.now() - started; }
  }));
  const groups = settled.map((result, index) => ({
    provider: providers[index],
    label: searchProviders[providers[index]].label,
    results: result.status === "fulfilled" ? result.value : [],
    error: result.status === "rejected" ? "No se pudo buscar en esta plataforma ahora mismo." : null,
    // Para diagnosticar (la interfaz no lo usa).
    detail: result.status === "rejected" ? String(result.reason instanceof Error ? result.reason.message : result.reason).slice(0, 300) : null,
    ms: timings[index] ?? null
  }));
  return json(200, { query, groups });
}

async function listen_(ctx: Ctx): Promise<Reply> {
  const analysis = analyzeUrl(ctx.query.get("url"));
  if (!analysis) return fail(400, "Falta la URL que quieres escuchar.", "URL inválida");
  const warm = ctx.query.get("warm") === "1";
  const fresh = ctx.query.get("fresh") === "1";
  const video = ctx.query.get("video") === "1";
  try {
    const direct = await resolveDirect(analysis.url, video ? "video" : "audio", fresh);
    // HLS (algunas canciones de SoundCloud): el reproductor de iOS lo entiende tal cual.
    if (direct.hls) return warm ? empty() : redirect(direct.url);
    return { kind: "proxy", url: direct.url, headers: direct.headers, key: direct.key, mime: direct.mime, warm, fresh };
  } catch (error) {
    return fail(422, error instanceof Error ? error.message : "No se pudo sacar el audio.", "No se puede escuchar");
  }
}

async function preview(ctx: Ctx): Promise<Reply> {
  const analysis = analyzeUrl(ctx.body.url);
  if (!analysis) return fail(400, "Envía una URL completa que empiece por http:// o https://.", "URL inválida");
  const wantsVideo = ctx.body.kind !== "audio" && Boolean(youtubeVideoId(analysis.url));
  try {
    const direct = await resolveDirect(analysis.url, wantsVideo ? "video" : "audio").catch((error) => {
      if (wantsVideo) return resolveDirect(analysis.url, "audio");
      throw error;
    });
    const hasVideo = wantsVideo && /video/.test(direct.mime ?? "");
    const streamUrl = `/api/listen?url=${encodeURIComponent(analysis.url)}${hasVideo ? "&video=1" : ""}`;
    return json(200, { streamUrl, audioUrl: null, hasVideo, durationSeconds: direct.duration, title: direct.title, thumbnailUrl: direct.thumbnail });
  } catch (error) {
    return fail(422, error instanceof Error ? error.message : "No se pudo preparar la vista previa.", "Sin vista previa");
  }
}

async function metadataRoute(ctx: Ctx): Promise<Reply> {
  const analysis = analyzeUrl(ctx.body.url);
  if (!analysis) return fail(400, "Envía una URL completa que empiece por http:// o https://.", "URL inválida");
  try {
    const data = await metadata(analysis.url, ctx.body.playlist === true || looksLikePlaylist(analysis.url));
    return json(200, { message: "Metadatos consultados correctamente.", analysis, metadata: data });
  } catch (error) {
    return fail(422, error instanceof Error ? error.message : "No se pudieron consultar los metadatos.", "No se pudieron consultar los metadatos");
  }
}

const formats = ["mp4", "mp3", "m4a", "opus", "flac"] as const;

function download(ctx: Ctx): Reply {
  const analysis = analyzeUrl(ctx.body.url);
  const format = ctx.body.format as (typeof formats)[number];
  if (!analysis || !formats.includes(format)) return fail(400, "Envía una URL válida y un formato.", "Solicitud inválida");
  const playlist = ctx.body.playlist === true;
  const items = playlist && Array.isArray(ctx.body.playlistItems) ? ctx.body.playlistItems.map(Number).filter((item) => Number.isInteger(item) && item > 0 && item <= maxPlaylistItems) : null;
  const section = !playlist && typeof ctx.body.section === "object" && ctx.body.section ? ctx.body.section as { start: number; end: number } : null;
  const job = enqueue({
    url: analysis.url,
    platform: analysis.platform,
    format,
    quality: String(ctx.body.quality ?? "best"),
    title: typeof ctx.body.title === "string" && ctx.body.title.trim() ? ctx.body.title.trim().slice(0, 200) : null,
    playlist,
    playlistItems: items && items.length ? items : null,
    playlistTitle: typeof ctx.body.playlistTitle === "string" ? ctx.body.playlistTitle : null,
    skipDuplicates: ctx.body.skipDuplicates !== false,
    section
  });
  return json(202, publicJob(job));
}

function downloadBatch(ctx: Ctx): Reply {
  const format = ctx.body.format as (typeof formats)[number];
  if (!formats.includes(format)) return fail(400, "Elige un formato.", "Solicitud inválida");
  const raw = Array.isArray(ctx.body.urls) ? ctx.body.urls : typeof ctx.body.urls === "string" ? ctx.body.urls.split(/\s+/) : [];
  const urls = [...new Set(raw.map((value) => String(value).trim()).filter(Boolean))].slice(0, 200);
  const created: unknown[] = [];
  const rejected: Array<{ url: string; reason: string }> = [];
  for (const url of urls) {
    const analysis = analyzeUrl(url);
    if (!analysis) { rejected.push({ url, reason: "No es una URL válida" }); continue; }
    const playlist = ctx.body.allowPlaylists === true && looksLikePlaylist(analysis.url);
    created.push(publicJob(enqueue({ url: analysis.url, platform: analysis.platform, format, quality: String(ctx.body.quality ?? "best"), title: null, playlist, playlistItems: null, playlistTitle: null, skipDuplicates: ctx.body.skipDuplicates !== false, section: null })));
  }
  return json(created.length ? 202 : 400, { created, rejected, message: created.length ? `${created.length} descarga(s) añadidas a la cola.` : "Ninguna URL era válida." });
}

async function library(): Promise<Reply> {
  const { documents } = await paths();
  return json(200, { tracks: await listTracks(), folders: [documents], extraFolders: [], scan: { running: false, done: 0, total: 0, startedAt: 0 } });
}

async function libraryStream(id: string): Promise<Reply> {
  const { full } = await relativeFromId(id);
  return { kind: "file", path: full, mime: mimeOf(full) };
}

async function libraryCover(id: string): Promise<Reply> {
  const { relative } = await relativeFromId(id);
  const file = await coverPath(relative);
  if (await invoke<boolean>("fs_exists", { path: file }).catch(() => false)) return { kind: "file", path: file, mime: "image/jpeg" };
  const meta = await readMeta(relative);
  if (meta?.cover) return redirect(meta.cover);
  return fail(404, "Sin portada", "Sin portada");
}

async function playlists(ctx: Ctx, id: string | null): Promise<Reply> {
  const all = await loadPlaylists();
  if (ctx.method === "GET") return json(200, { playlists: all.map(publicPlaylist) });
  if (ctx.method === "POST" && !id) {
    const name = typeof ctx.body.name === "string" && ctx.body.name.trim() ? ctx.body.name.trim().slice(0, 80) : "Nueva lista";
    const playlist: Playlist = { id: crypto.randomUUID(), name, tracks: cleanTracks(ctx.body.tracks), createdAt: Date.now(), updatedAt: Date.now() };
    all.push(playlist);
    await savePlaylists(all);
    return json(201, { playlist: publicPlaylist(playlist), playlists: all.map(publicPlaylist) });
  }
  const playlist = all.find((item) => item.id === id);
  if (ctx.method === "DELETE") {
    const rest = all.filter((item) => item.id !== id);
    await savePlaylists(rest);
    return json(200, { playlists: rest.map(publicPlaylist) });
  }
  if (!playlist) return fail(404, "La lista ya no existe.", "Lista no encontrada");
  if (typeof ctx.body.name === "string" && ctx.body.name.trim()) playlist.name = ctx.body.name.trim().slice(0, 80);
  if (Array.isArray(ctx.body.tracks)) playlist.tracks = cleanTracks(ctx.body.tracks);
  if (Array.isArray(ctx.body.add)) {
    const additions = cleanTracks(ctx.body.add);
    const position = Number.isInteger(ctx.body.position) ? Math.max(0, Math.min(playlist.tracks.length, ctx.body.position as number)) : playlist.tracks.length;
    playlist.tracks.splice(position, 0, ...additions);
  }
  playlist.updatedAt = Date.now();
  await savePlaylists(all);
  return json(200, { playlist: publicPlaylist(playlist), playlists: all.map(publicPlaylist) });
}

async function forget(ctx: Ctx): Promise<Reply> {
  // En el iPhone «Quitar» borra el archivo de Documentos.
  const ids = Array.isArray(ctx.body.ids) ? ctx.body.ids.filter((item): item is string => typeof item === "string") : [];
  for (const id of ids) {
    const { full } = await relativeFromId(id);
    await invoke("fs_remove", { path: full }).catch(() => undefined);
  }
  return json(200, { removed: ids.length });
}

async function route(ctx: Ctx): Promise<Reply> {
  const { method, path } = ctx;
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  const is = (verb: string, route: string) => method === verb && path === route;

  if (is("GET", "/api/health")) return json(200, { status: "ok", service: "antitube-ios", desktop: true, mobile: true, pageMs: Math.round(performance.now()) });
  if (is("GET", "/api/auth/session")) return json(200, { authenticated: true });
  if (is("GET", "/api/setup/status")) return json(200, { running: false, ready: true, steps: [], tools: {} });
  if (is("POST", "/api/search")) return search(ctx);
  if (is("GET", "/api/listen")) return listen_(ctx);
  if (is("POST", "/api/preview")) return preview(ctx);
  if (is("POST", "/api/analyze")) {
    const analysis = analyzeUrl(ctx.body.url);
    return analysis ? json(200, { message: "URL analizada correctamente.", analysis }) : fail(400, "Envía una URL completa que empiece por http:// o https://.", "URL inválida");
  }
  if (is("POST", "/api/metadata")) return metadataRoute(ctx);
  if (is("POST", "/api/download")) return download(ctx);
  if (is("POST", "/api/download/batch")) return downloadBatch(ctx);
  if (method === "GET" && parts[1] === "download" && parts[2]) {
    const job = getJob(parts[2]);
    return job ? json(200, publicJob(job)) : fail(404, "La tarea de descarga ya no existe.", "Tarea no encontrada");
  }
  if (is("GET", "/api/jobs")) return json(200, listJobs());
  if (is("POST", "/api/jobs/clear")) { clearFinished(); return json(200, listJobs()); }
  if (parts[1] === "jobs" && parts[2]) {
    const action = method === "DELETE" ? "delete" : parts[3];
    if (action === "pause" || action === "resume" || action === "cancel" || action === "delete") {
      const job = jobAction(parts[2], action);
      return job ? json(200, action === "delete" ? listJobs() : publicJob(job)) : fail(404, "La tarea ya no existe.", "Tarea no encontrada");
    }
  }
  if (is("GET", "/api/settings")) return json(200, { downloadDirectory: libraryLocation, defaultDownloadDirectory: libraryLocation, maxConcurrent: getMaxConcurrent() });
  if (is("POST", "/api/settings/concurrency")) return json(200, { maxConcurrent: setMaxConcurrent(Number(ctx.body.maxConcurrent)) });
  if (is("GET", "/api/library")) return library();
  if (method === "GET" && parts[1] === "library" && parts[2] === "stream" && parts[3]) return libraryStream(parts[3]);
  if (method === "GET" && parts[1] === "library" && parts[2] === "cover" && parts[3]) return libraryCover(parts[3]);
  if (is("POST", "/api/library/forget")) return forget(ctx);
  if (parts[1] === "library" && ["import", "folders", "reveal"].includes(parts[2] ?? "")) return fail(400, "En el iPhone, añade música copiándola a la carpeta AntiTube desde la app Archivos.", "No disponible en iPhone");
  if (parts[1] === "playlists") return playlists(ctx, parts[2] ?? null);
  if (is("GET", "/api/shazam/history")) return json(200, { entries: [] });
  if (parts[1] === "shazam") return fail(501, "Reconocer canciones todavía no está disponible en la app de iPhone.", "No disponible en iPhone");
  if (is("POST", "/api/desktop/open")) return json(200, { ok: true });
  return fail(404, "Esto no está disponible en la app de iPhone.", "No disponible en iPhone");
}

async function handle(request: EngineRequest): Promise<void> {
  let reply: Reply;
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    let body: Record<string, unknown> = {};
    if (request.body) {
      try { body = JSON.parse(new TextDecoder().decode(fromBase64(request.body))) as Record<string, unknown>; } catch { body = {}; }
    }
    reply = await route({ method: request.method.toUpperCase(), path: url.pathname.replace(/\/+$/, "") || "/", query: url.searchParams, body });
  } catch (error) {
    reply = fail(500, error instanceof Error ? error.message : "Error inesperado en el motor.");
  }
  await invoke("engine_reply", { id: request.id, reply }).catch(() => undefined);
}

let started: Promise<void> | null = null;

/** Arranca el motor (una vez por página). */
export function startEngine(): Promise<void> {
  started ??= (async () => {
    await listen<EngineRequest>("engine-request", (request) => { void handle(request); });
    await invoke("engine_ready");
    warmup();
  })();
  return started;
}
