/**
 * Fuentes del motor de iPhone: YouTube (YouTube.js), SoundCloud, Bandcamp y
 * Audius. Es una versión para el navegador de backend/src/direct.ts y media.ts:
 * todas las peticiones salen por Rust (nativeFetch), sin CORS.
 */

import type { Innertube } from "youtubei.js/web";
import { getJson, getText, nativeFetch } from "./native";

export type Provider = "youtube" | "ytmusic" | "soundcloud" | "bandcamp" | "audius";
export type SearchResult = { provider: Provider; id: string | null; title: string; uploader: string | null; durationSeconds: number | null; thumbnailUrl: string | null; url: string };

/** Audio (o vídeo) listo para descargar: URL directa y cabeceras que pide la plataforma. */
export type Direct = {
  url: string;
  headers: Array<[string, string]>;
  mime: string | null;
  bitrate: number | null;
  duration: number | null;
  title: string | null;
  artist: string | null;
  thumbnail: string | null;
  hls: boolean;
  /** Clave estable para la caché de Rust. */
  key: string;
};

export type Entry = { index: number; id: string | null; title: string; uploader: string | null; sourceUrl: string | null; durationSeconds: number | null; thumbnailUrl: string | null };

export type Metadata = {
  id: string | null;
  title: string | null;
  sourceUrl: string;
  uploader: string | null;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  extractor: string | null;
  isPlaylist: boolean;
  playlistTitle: string | null;
  playlistCount: number | null;
  playlistEntries: Entry[];
  audio: { m4a: { kbps: number | null } | null; opus: { kbps: number | null } | null; lossless: { codec: string } | null; best: { codec: string; kbps: number | null } | null } | null;
};

// Navegador de escritorio: con uno de móvil, SoundCloud redirige a su web móvil (sin client_id).
const browserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
export const maxPlaylistItems = 50;

export function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------- YouTube

type YouTubeLib = typeof import("youtubei.js/web");
let library: Promise<YouTubeLib> | null = null;

function youtubeLib(): Promise<YouTubeLib> {
  library ??= import("youtubei.js/web").then((lib) => {
    // El reproductor de YouTube trae una función que descifra algunas URLs
    // (solo hace falta con los clientes de respaldo; visionOS no la necesita).
    lib.Platform.shim.eval = ((data: { output: string }, env: Record<string, string | undefined>) =>
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      new Function("n", "sp", "sig", `${data.output}\nreturn process(n, sp, sig);`)(env.n ?? "", env.sp ?? "", env.sig ?? "")) as never;
    return lib;
  });
  return library;
}

type Session = { client: Promise<Innertube>; created: number };
const sessions: { lite: Session | null; full: Session | null } = { lite: null, full: null };

function youtube(kind: "lite" | "full" = "lite"): Promise<Innertube> {
  const current = sessions[kind];
  if (!current || Date.now() - current.created > 6 * 60 * 60 * 1000) {
    const client = youtubeLib().then((lib) => lib.Innertube.create({ fetch: nativeFetch as never, retrieve_player: kind === "full", lang: "es", location: "ES" }));
    client.catch(() => { sessions[kind] = null; });
    sessions[kind] = { client, created: Date.now() };
  }
  return (sessions[kind] as Session).client;
}

export function warmup(): void {
  void youtube("lite").catch(() => undefined);
  void soundcloudClientId().catch(() => undefined);
}

export function youtubeVideoId(value: string): string | null {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\.|^m\.|^music\./, "");
    if (host === "youtu.be") return /^[\w-]{11}$/.test(url.pathname.slice(1)) ? url.pathname.slice(1) : null;
    if (!/(^|\.)youtube(-nocookie)?\.com$/.test(host)) return null;
    const fromQuery = url.searchParams.get("v");
    if (fromQuery && /^[\w-]{11}$/.test(fromQuery)) return fromQuery;
    const fromPath = /^\/(?:shorts|embed|live|v)\/([\w-]{11})/.exec(url.pathname);
    return fromPath ? fromPath[1] : null;
  } catch {
    return null;
  }
}

function youtubePlaylistId(value: string): string | null {
  try {
    const list = new URL(value).searchParams.get("list");
    return list && /^[\w-]{10,}$/.test(list) ? list : null;
  } catch {
    return null;
  }
}

const needsPlayer = new Set(["TV", "TV_SIMPLY", "WEB", "MWEB", "WEB_EMBEDDED", "ANDROID"]);
const clientOrder = ["VISIONOS", "IOS", "TV_SIMPLY", "ANDROID_VR"];

type YouTubeFormat = { itag?: number; mime_type?: string; bitrate?: number; has_audio?: boolean; has_video?: boolean; is_drc?: boolean; height?: number; decipher: (player?: unknown) => Promise<string> };

/** Mejor formato para iPhone: AAC (M4A) antes que Opus, que iOS no siempre reproduce. */
function pickAudio(formats: YouTubeFormat[]): YouTubeFormat | null {
  const audio = formats.filter((format) => format.has_audio && !format.has_video && !format.is_drc);
  const aac = audio.filter((format) => /mp4a|audio\/mp4/.test(format.mime_type ?? ""));
  const pool = aac.length > 0 ? aac : audio;
  return pool.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0] ?? null;
}

function pickMuxed(formats: YouTubeFormat[]): YouTubeFormat | null {
  return formats.filter((format) => format.has_audio && format.has_video && /mp4/.test(format.mime_type ?? "")).sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0] ?? null;
}

async function youtubeDirect(videoId: string, kind: "audio" | "video"): Promise<Direct> {
  const lib = await youtubeLib();
  const errors: string[] = [];
  for (const client of [...clientOrder]) {
    try {
      const yt = await youtube(needsPlayer.has(client) ? "full" : "lite");
      const info = await yt.getBasicInfo(videoId, { client: client as never });
      const status = info.playability_status?.status;
      if (status !== "OK" || info.basic_info.is_live) { errors.push(`${client}: ${status ?? "?"}`); continue; }
      const streaming = info.streaming_data as unknown as { adaptive_formats?: YouTubeFormat[]; formats?: YouTubeFormat[] } | undefined;
      const format = kind === "video" ? pickMuxed(streaming?.formats ?? []) : pickAudio(streaming?.adaptive_formats ?? []);
      if (!format) { errors.push(`${client}: sin ${kind === "video" ? "vídeo con audio" : "audio"}`); continue; }
      const url = await format.decipher(needsPlayer.has(client) ? yt.session.player : undefined);
      if (!url) { errors.push(`${client}: sin URL`); continue; }
      // El cliente que funciona pasa a ser el primero.
      if (clientOrder[0] !== client) { clientOrder.splice(clientOrder.indexOf(client), 1); clientOrder.unshift(client); }
      const agent = (lib.Constants.CLIENTS as Record<string, { USER_AGENT?: string }>)[client]?.USER_AGENT;
      const basic = info.basic_info as unknown as { title?: string; author?: string; duration?: number; channel?: { name?: string } };
      return {
        url,
        headers: agent ? [["User-Agent", agent]] : [],
        mime: format.mime_type ?? null,
        bitrate: format.bitrate ?? null,
        duration: basic.duration ?? null,
        title: basic.title ?? null,
        artist: basic.author ?? basic.channel?.name ?? null,
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        hls: false,
        key: `yt-${videoId}-${kind === "video" ? "v" : `a${format.itag ?? ""}`}`
      };
    } catch (error) {
      errors.push(`${client}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 120));
    }
  }
  throw new Error(kind === "video"
    ? "Este vídeo no tiene una versión con audio y vídeo juntos que el iPhone pueda guardar sin convertir. Prueba a bajar solo el audio."
    : `YouTube no dio audio (${errors.join(" | ")})`);
}

export async function youtubeSearch(query: string, limit: number): Promise<SearchResult[]> {
  const yt = await youtube("lite");
  const { YTNodes } = await youtubeLib();
  const search = await yt.search(query, { type: "video" });
  const found: SearchResult[] = [];
  for (const node of search.results) {
    if (!node.is(YTNodes.Video)) continue;
    const video = node.as(YTNodes.Video);
    if (!video.video_id || video.is_live) continue;
    found.push({ provider: "youtube", id: video.video_id, title: video.title.toString(), uploader: video.author?.name ?? null, durationSeconds: video.duration?.seconds || null, thumbnailUrl: `https://i.ytimg.com/vi/${video.video_id}/mqdefault.jpg`, url: `https://www.youtube.com/watch?v=${video.video_id}` });
    if (found.length >= limit) break;
  }
  return found;
}

export async function youtubeMusicSearch(query: string, limit: number): Promise<SearchResult[]> {
  const yt = await youtube("lite");
  const { YTNodes } = await youtubeLib();
  const search = await yt.music.search(query, { type: "song" });
  const found: SearchResult[] = [];
  for (const node of search.songs?.contents ?? []) {
    if (!node.is(YTNodes.MusicResponsiveListItem)) continue;
    const song = node.as(YTNodes.MusicResponsiveListItem);
    if (!song.id || !/^[\w-]{11}$/.test(song.id)) continue;
    const thumbnail = song.thumbnail?.contents?.at(-1)?.url ?? `https://i.ytimg.com/vi/${song.id}/mqdefault.jpg`;
    found.push({ provider: "ytmusic", id: song.id, title: song.title ?? "", uploader: song.artists?.map((artist) => artist.name).join(", ") || null, durationSeconds: song.duration?.seconds || null, thumbnailUrl: thumbnail, url: `https://www.youtube.com/watch?v=${song.id}` });
    if (found.length >= limit) break;
  }
  return found;
}

async function youtubePlaylist(listId: string): Promise<{ title: string | null; uploader: string | null; entries: Entry[] }> {
  const yt = await youtube("lite");
  const playlist = await yt.getPlaylist(listId);
  const info = playlist.info as unknown as { title?: string; author?: { name?: string } };
  const entries: Entry[] = [];
  for (const item of playlist.videos as unknown as Array<{ id?: string; title?: { toString(): string }; author?: { name?: string }; duration?: { seconds?: number } }>) {
    if (!item.id || !/^[\w-]{11}$/.test(item.id)) continue;
    entries.push({ index: entries.length + 1, id: item.id, title: item.title?.toString() ?? item.id, uploader: item.author?.name ?? null, sourceUrl: `https://www.youtube.com/watch?v=${item.id}`, durationSeconds: item.duration?.seconds || null, thumbnailUrl: `https://i.ytimg.com/vi/${item.id}/mqdefault.jpg` });
    if (entries.length >= maxPlaylistItems) break;
  }
  return { title: info.title ?? null, uploader: info.author?.name ?? null, entries };
}

// ---------------------------------------------------------------- SoundCloud

let clientId: { value: string; expires: number } | null = null;

async function soundcloudClientId(refresh = false): Promise<string> {
  if (!refresh && clientId && clientId.expires > Date.now()) return clientId.value;
  const page = await getText("https://soundcloud.com/", { "User-Agent": browserAgent });
  const scripts = [...page.matchAll(/<script[^>]+src="([^"]+)"/g)].map((match) => match[1]).reverse();
  for (const src of scripts) {
    const script = await getText(src, { "User-Agent": browserAgent }).catch(() => "");
    const found = /client_id\s*:\s*"([0-9a-zA-Z]{32})"/.exec(script);
    if (found) {
      clientId = { value: found[1], expires: Date.now() + 6 * 60 * 60 * 1000 };
      return found[1];
    }
  }
  throw new Error("No se encontró el client_id de SoundCloud");
}

async function soundcloudApi<T>(target: string, retry = true): Promise<T> {
  const id = await soundcloudClientId(!retry);
  const response = await nativeFetch(`${target}${target.includes("?") ? "&" : "?"}client_id=${id}`, { headers: { "User-Agent": browserAgent } });
  if ((response.status === 401 || response.status === 403) && retry) return soundcloudApi<T>(target, false);
  if (!response.ok) throw new Error(`SoundCloud respondió ${response.status}`);
  return await response.json() as T;
}

type ScTranscoding = { url?: string; snipped?: boolean; preset?: string; quality?: string; format?: { protocol?: string; mime_type?: string } };
type ScTrack = { kind?: string; id?: number; title?: string; duration?: number; full_duration?: number; artwork_url?: string | null; permalink_url?: string; track_authorization?: string; user?: { username?: string; avatar_url?: string }; media?: { transcodings?: ScTranscoding[] } };
type ScPlaylist = { kind?: string; title?: string; user?: { username?: string }; artwork_url?: string | null; tracks?: ScTrack[] };

function scArtwork(track: ScTrack): string | null {
  return (track.artwork_url ?? track.user?.avatar_url ?? null)?.replace("-large.", "-t500x500.") ?? null;
}

function scDuration(track: ScTrack): number | null {
  const value = track.full_duration ?? track.duration;
  return typeof value === "number" ? Math.round(value / 1000) : null;
}

/**
 * Para iPhone: MP3 progresivo primero (un archivo entero, se guarda tal cual).
 * El AAC «progresivo» de SoundCloud a veces es solo el principio de un MP4
 * fragmentado (unos KB), así que el HLS (que iOS reproduce y que aquí se
 * descarga trozo a trozo) va antes que él.
 */
function scRank(item: ScTranscoding): number {
  const mime = item.format?.mime_type ?? "";
  const progressive = item.format?.protocol === "progressive";
  if (progressive && /mpeg/.test(mime)) return 4;
  if (!progressive && /mp4|aac/.test(mime)) return 3;
  if (!progressive && /mpeg/.test(mime)) return 2;
  return progressive ? 1 : 0;
}

/** Trozos de una lista HLS (con su cabecera EXT-X-MAP si es MP4 fragmentado). */
export async function hlsParts(url: string): Promise<{ parts: string[]; fragmentedMp4: boolean }> {
  let playlistUrl = url;
  let text = await getText(playlistUrl);
  // Lista maestra: se elige la variante de más calidad.
  if (/#EXT-X-STREAM-INF/.test(text)) {
    const variants = [...text.matchAll(/#EXT-X-STREAM-INF:([^\n]*)\n([^\n#][^\n]*)/g)].map((match) => ({ bandwidth: Number(/BANDWIDTH=(\d+)/.exec(match[1])?.[1] ?? 0), uri: match[2].trim() }));
    const best = variants.sort((a, b) => b.bandwidth - a.bandwidth)[0];
    if (!best) throw new Error("Lista HLS vacía");
    playlistUrl = new URL(best.uri, playlistUrl).toString();
    text = await getText(playlistUrl);
  }
  const parts: string[] = [];
  const map = /#EXT-X-MAP:URI="([^"]+)"/.exec(text);
  if (map) parts.push(new URL(map[1], playlistUrl).toString());
  for (const line of text.split("\n")) {
    const value = line.trim();
    if (value && !value.startsWith("#")) parts.push(new URL(value, playlistUrl).toString());
  }
  if (/#EXT-X-KEY:METHOD=(?!NONE)/.test(text)) throw new Error("Este audio está cifrado y no se puede guardar.");
  return { parts, fragmentedMp4: Boolean(map) };
}

function isSoundCloud(url: string): boolean {
  try { return /(^|\.)soundcloud\.com$/.test(new URL(url).hostname); } catch { return false; }
}

async function soundcloudResolve(url: string): Promise<ScTrack & ScPlaylist> {
  const target = /api(-v2)?\.soundcloud\.com\/tracks\/\d+/.test(url)
    ? url.split("?")[0].replace("api.soundcloud.com", "api-v2.soundcloud.com")
    : `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(url)}`;
  return soundcloudApi<ScTrack & ScPlaylist>(target);
}

async function soundcloudDirect(url: string): Promise<Direct> {
  const track = await soundcloudResolve(url);
  if (track.kind !== "track") throw new Error("Ese enlace de SoundCloud no es una canción.");
  const options = (track.media?.transcodings ?? []).filter((item) => item.url && !item.snipped && !/opus|ogg/.test(item.format?.mime_type ?? "")).sort((a, b) => scRank(b) - scRank(a));
  let skipped = 0;
  for (const chosen of options) {
    try {
      const stream = await soundcloudApi<{ url?: string }>(`${chosen.url}${track.track_authorization ? `?track_authorization=${track.track_authorization}` : ""}`);
      if (!stream.url) continue;
      // Un archivo progresivo mucho más pequeño de lo que dura la canción es un trozo
      // (vista previa de Go+ o MP4 cortado): se prueba la siguiente versión.
      const seconds = scDuration(track);
      if (chosen.format?.protocol === "progressive" && seconds) {
        const head = await nativeFetch(stream.url, { method: "HEAD", headers: { "User-Agent": browserAgent } }).catch(() => null);
        const length = Number(head?.headers.get("content-length") ?? 0);
        if (length > 0 && length < seconds * 4000) { skipped += 1; continue; }
      }
      return { url: stream.url, headers: [], mime: chosen.format?.mime_type ?? null, bitrate: null, duration: scDuration(track), title: track.title ?? null, artist: track.user?.username ?? null, thumbnail: scArtwork(track), hls: chosen.format?.protocol === "hls", key: `sc-${track.id ?? hash(url)}-${chosen.preset ?? "x"}` };
    } catch { /* siguiente versión */ }
  }
  throw new Error(skipped > 0 || options.length === 0 ? "SoundCloud solo deja escuchar un trozo de esta canción (es de SoundCloud Go+)." : "SoundCloud no dio ninguna versión reproducible.");
}

export async function soundcloudSearch(query: string, limit: number): Promise<SearchResult[]> {
  const data = await soundcloudApi<{ collection?: ScTrack[] }>(`https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&limit=${limit}`);
  return (data.collection ?? []).filter((track) => track.permalink_url && track.title).slice(0, limit).map((track) => ({
    provider: "soundcloud" as const, id: String(track.id ?? ""), title: track.title as string, uploader: track.user?.username ?? null, durationSeconds: scDuration(track), thumbnailUrl: scArtwork(track), url: track.permalink_url as string
  }));
}

async function soundcloudTracks(ids: number[]): Promise<Map<number, ScTrack>> {
  const result = new Map<number, ScTrack>();
  for (let start = 0; start < ids.length; start += 50) {
    const batch = ids.slice(start, start + 50);
    const tracks = await soundcloudApi<ScTrack[]>(`https://api-v2.soundcloud.com/tracks?ids=${batch.join(",")}`);
    for (const track of tracks) if (track.id !== undefined) result.set(track.id, track);
  }
  return result;
}

// ---------------------------------------------------------------- Bandcamp y Audius

function decodeHtml(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, " ")
    .trim();
}

function unescapeAttribute(value: string): string {
  return value.replace(/&quot;/g, "\"").replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function cleanUrl(url: string): string {
  try { const parsed = new URL(url); parsed.search = ""; parsed.hash = ""; return parsed.toString(); } catch { return url; }
}

export async function bandcampSearch(query: string, limit: number): Promise<SearchResult[]> {
  const data = await getJson<{ auto?: { results?: Array<{ type?: string; id?: number; name?: string; band_name?: string; img?: string; item_url_path?: string; item_url_root?: string }> } }>(
    "https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic",
    { method: "POST", headers: { "User-Agent": browserAgent, "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ search_text: query, search_filter: "t", full_page: true, fan_id: null }) }
  );
  return (data.auto?.results ?? [])
    .filter((item) => item.type === "t" && item.name && (item.item_url_path || item.item_url_root))
    .map((item): SearchResult => {
      const url = item.item_url_path && /^https?:/.test(item.item_url_path) ? item.item_url_path : `${item.item_url_root ?? ""}${item.item_url_path ?? ""}`;
      return { provider: "bandcamp", id: item.id ? String(item.id) : null, title: item.name as string, uploader: item.band_name ?? null, durationSeconds: null, thumbnailUrl: item.img ?? null, url: cleanUrl(url) };
    })
    .filter((item) => /^https?:\/\/[^/]+\/track\//.test(item.url))
    .slice(0, limit);
}

type BandcampTrack = { title?: string; duration?: number; file?: Record<string, string> | null; title_link?: string; track_num?: number };

async function bandcampPage(url: string): Promise<{ artist: string | null; album: string | null; art: string | null; tracks: BandcampTrack[] }> {
  const html = await getText(url, { "User-Agent": browserAgent });
  const raw = /data-tralbum="([^"]+)"/.exec(html)?.[1];
  if (!raw) throw new Error("No se encontró el audio en la página de Bandcamp.");
  const data = JSON.parse(unescapeAttribute(raw)) as { artist?: string; current?: { title?: string }; art_id?: number; trackinfo?: BandcampTrack[] };
  const art = data.art_id ? `https://f4.bcbits.com/img/a${data.art_id}_10.jpg` : null;
  return { artist: data.artist ?? null, album: data.current?.title ?? null, art, tracks: data.trackinfo ?? [] };
}

async function bandcampDirect(url: string): Promise<Direct> {
  const page = await bandcampPage(url);
  const track = page.tracks.find((item) => item.file?.["mp3-128"]);
  if (!track?.file) throw new Error("Esta canción de Bandcamp no se puede escuchar gratis.");
  return { url: track.file["mp3-128"], headers: [["User-Agent", browserAgent]], mime: "audio/mpeg", bitrate: 128_000, duration: track.duration ?? null, title: track.title ?? null, artist: page.artist, thumbnail: page.art, hls: false, key: `bc-${hash(url)}` };
}

let audiusHost = "https://api.audius.co";

export async function audiusSearch(query: string, limit: number): Promise<SearchResult[]> {
  type AudiusTrack = { id?: string; title?: string; duration?: number; permalink?: string; is_streamable?: boolean; is_delete?: boolean; user?: { name?: string; handle?: string }; artwork?: Record<string, string> | null };
  const path = `/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=AntiTube`;
  let data: { data?: AudiusTrack[] } | null = null;
  try {
    data = await getJson<{ data?: AudiusTrack[] }>(`${audiusHost}${path}`, { headers: { Accept: "application/json" } });
  } catch {
    const hosts = await getJson<{ data?: string[] }>("https://api.audius.co", { headers: { Accept: "application/json" } });
    for (const host of hosts.data ?? []) {
      try { data = await getJson<{ data?: AudiusTrack[] }>(`${host}${path}`, { headers: { Accept: "application/json" } }); audiusHost = host; break; } catch { /* siguiente nodo */ }
    }
  }
  if (!data) throw new Error("Audius no responde");
  return (data.data ?? []).filter((track) => track.permalink && track.title && track.is_streamable !== false && !track.is_delete).slice(0, limit).map((track) => ({
    provider: "audius" as const, id: track.id ?? null, title: track.title as string, uploader: track.user?.name ?? track.user?.handle ?? null, durationSeconds: typeof track.duration === "number" ? track.duration : null, thumbnailUrl: track.artwork?.["480x480"] ?? track.artwork?.["150x150"] ?? null, url: `https://audius.co${track.permalink}`
  }));
}

async function audiusDirect(url: string): Promise<Direct> {
  const resolved = await getJson<{ data?: { id?: string; title?: string; duration?: number; user?: { name?: string }; artwork?: Record<string, string> | null } }>(`${audiusHost}/v1/resolve?url=${encodeURIComponent(url)}&app_name=AntiTube`, { headers: { Accept: "application/json" } });
  const track = resolved.data;
  if (!track?.id) throw new Error("No se encontró la canción en Audius.");
  return { url: `${audiusHost}/v1/tracks/${track.id}/stream?app_name=AntiTube`, headers: [], mime: "audio/mpeg", bitrate: 320_000, duration: track.duration ?? null, title: track.title ?? null, artist: track.user?.name ?? null, thumbnail: track.artwork?.["480x480"] ?? null, hls: false, key: `au-${track.id}` };
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

// ---------------------------------------------------------------- Comunes

const resolved = new Map<string, { direct: Promise<Direct>; expires: number }>();

/** Audio (o vídeo con audio) de una URL, recordado 2 h. */
export function resolveDirect(url: string, kind: "audio" | "video" = "audio", fresh = false): Promise<Direct> {
  const cacheKey = `${kind}:${url}`;
  const cached = resolved.get(cacheKey);
  if (!fresh && cached && cached.expires > Date.now()) return cached.direct;
  const direct = (async () => {
    const videoId = youtubeVideoId(url);
    if (videoId) return youtubeDirect(videoId, kind);
    if (kind === "video") throw new Error("En iPhone solo se pueden ver o guardar vídeos de YouTube.");
    if (isSoundCloud(url)) return soundcloudDirect(url);
    const host = hostOf(url);
    if (host === "audius.co") return audiusDirect(url);
    if (host.endsWith("bandcamp.com") || /\/track\//.test(url)) return bandcampDirect(url);
    throw new Error("En iPhone, AntiTube funciona con YouTube, YouTube Music, SoundCloud, Bandcamp y Audius.");
  })();
  resolved.set(cacheKey, { direct, expires: Date.now() + 2 * 60 * 60 * 1000 });
  direct.catch(() => resolved.delete(cacheKey));
  return direct;
}

export function looksLikePlaylist(url: string): boolean {
  return Boolean(youtubePlaylistId(url) && !youtubeVideoId(url)) || (isSoundCloud(url) && /\/sets\//.test(url)) || /bandcamp\.com\/album\//.test(url);
}

function extractor(url: string): string {
  if (youtubeVideoId(url) || youtubePlaylistId(url)) return "Youtube";
  if (isSoundCloud(url)) return "Soundcloud";
  if (hostOf(url).endsWith("bandcamp.com")) return "Bandcamp";
  if (hostOf(url) === "audius.co") return "Audius";
  return "Generic";
}

function audioInfo(direct: Direct | null): Metadata["audio"] {
  const kbps = direct?.bitrate ? Math.round(direct.bitrate / 1000) : null;
  const aac = /mp4a|audio\/mp4/.test(direct?.mime ?? "");
  return { m4a: { kbps: aac ? kbps : null }, opus: null, lossless: null, best: { codec: aac ? "aac" : /mpeg/.test(direct?.mime ?? "") ? "mp3" : "aac", kbps } };
}

/** Datos para la tarjeta de «Descargar»: una canción o una lista. */
export async function metadata(url: string, includePlaylist: boolean): Promise<Metadata> {
  const base: Metadata = { id: null, title: null, sourceUrl: url, uploader: null, durationSeconds: null, thumbnailUrl: null, extractor: extractor(url), isPlaylist: false, playlistTitle: null, playlistCount: null, playlistEntries: [], audio: null };
  const listId = youtubePlaylistId(url);
  if (listId && (includePlaylist || !youtubeVideoId(url))) {
    const list = await youtubePlaylist(listId);
    return { ...base, id: listId, title: list.title, uploader: list.uploader, thumbnailUrl: list.entries[0]?.thumbnailUrl ?? null, isPlaylist: true, playlistTitle: list.title, playlistCount: list.entries.length, playlistEntries: list.entries };
  }
  if (isSoundCloud(url)) {
    const item = await soundcloudResolve(url);
    if (item.kind === "playlist") {
      const tracks = item.tracks ?? [];
      const missing = tracks.filter((track) => !track.title && track.id !== undefined).map((track) => track.id as number);
      const full = missing.length > 0 ? await soundcloudTracks(missing) : new Map<number, ScTrack>();
      const entries = tracks.slice(0, maxPlaylistItems).map((track, index): Entry => {
        const data = track.title ? track : full.get(track.id as number) ?? track;
        return { index: index + 1, id: String(data.id ?? ""), title: data.title ?? `Pista ${index + 1}`, uploader: data.user?.username ?? item.user?.username ?? null, sourceUrl: data.permalink_url ?? null, durationSeconds: scDuration(data), thumbnailUrl: scArtwork(data) };
      });
      return { ...base, title: item.title ?? null, uploader: item.user?.username ?? null, thumbnailUrl: entries[0]?.thumbnailUrl ?? null, isPlaylist: true, playlistTitle: item.title ?? null, playlistCount: entries.length, playlistEntries: entries };
    }
  }
  if (/bandcamp\.com\/album\//.test(url)) {
    const page = await bandcampPage(url);
    const origin = new URL(url).origin;
    const entries = page.tracks.filter((track) => track.title_link).slice(0, maxPlaylistItems).map((track, index): Entry => ({ index: index + 1, id: null, title: track.title ?? `Pista ${index + 1}`, uploader: page.artist, sourceUrl: `${origin}${track.title_link}`, durationSeconds: track.duration ? Math.round(track.duration) : null, thumbnailUrl: page.art }));
    return { ...base, title: page.album, uploader: page.artist, thumbnailUrl: page.art, isPlaylist: true, playlistTitle: page.album, playlistCount: entries.length, playlistEntries: entries };
  }
  const direct = await resolveDirect(url);
  return { ...base, id: youtubeVideoId(url), title: direct.title, uploader: direct.artist, durationSeconds: direct.duration ? Math.round(direct.duration) : null, thumbnailUrl: direct.thumbnail, audio: audioInfo(direct) };
}

export const searchProviders: Record<Provider, { label: string; search: (query: string, limit: number) => Promise<SearchResult[]> }> = {
  youtube: { label: "YouTube", search: youtubeSearch },
  ytmusic: { label: "YouTube Music", search: youtubeMusicSearch },
  soundcloud: { label: "SoundCloud", search: soundcloudSearch },
  bandcamp: { label: "Bandcamp", search: bandcampSearch },
  audius: { label: "Audius", search: audiusSearch }
};
