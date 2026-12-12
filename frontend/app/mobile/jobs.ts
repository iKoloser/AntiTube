/**
 * Cola de descargas del iPhone. Rust descarga el archivo (sin pasar los bytes
 * por la página) y avisa del progreso; aquí se decide qué bajar y con qué nombre.
 *
 * Diferencias con el PC: no hay FFmpeg, así que el audio se guarda en su
 * formato original (M4A/AAC de YouTube, MP3 de SoundCloud o Bandcamp) y los
 * vídeos solo en la versión de YouTube que ya trae audio y vídeo juntos.
 */

import { coverPath, encodeId, paths, safeName, writeMeta, forgetCover } from "./library";
import { invoke, listen } from "./native";
import { hlsParts, metadata, resolveDirect, type Entry } from "./sources";

type Format = "mp4" | "mp3" | "m4a" | "opus" | "flac";
type Status = "queued" | "downloading" | "paused" | "completed" | "failed" | "cancelled";

type Item = { index: number; title: string | null; percent: number; status: "downloading" | "done" | "skipped" };

export type Job = {
  id: string;
  title: string;
  url: string;
  platform: string;
  format: Format;
  quality: string;
  isPlaylist: boolean;
  createdAt: number;
  finishedAt: number | null;
  status: Status;
  items: Item[];
  skipped: number;
  playlistItems: number[] | null;
  progress: { percent: number; speed: string | null; eta: string | null; current: number | null; total: number | null; message: string };
  lastLog: string | null;
  result?: { message: string; files: Array<{ filename: string; downloadUrl: string }> };
  error?: { error: string; message: string };
  skipDuplicates: boolean;
  playlistTitle: string | null;
  section: { start: number; end: number } | null;
};

type Progress = { jobId: string; received: number; total: number | null; done: boolean; error: string | null };

const jobs = new Map<string, Job>();
const order: string[] = [];
let maxConcurrent = 2;
let active = 0;
const waiters = new Map<string, { onProgress: (received: number, total: number | null) => void; resolve: () => void; reject: (error: Error) => void }>();
let listening: Promise<void> | null = null;

function ensureListener(): Promise<void> {
  listening ??= listen<Progress>("download-progress", (event) => {
    const waiter = waiters.get(event.jobId);
    if (!waiter) return;
    if (!event.done) { waiter.onProgress(event.received, event.total); return; }
    waiters.delete(event.jobId);
    if (event.error) waiter.reject(new Error(event.error)); else waiter.resolve();
  });
  return listening;
}

async function nativeDownload(taskId: string, url: string, headers: Array<[string, string]>, dest: string, cacheKey: string | null, onProgress: (received: number, total: number | null) => void, parts: string[] = []): Promise<void> {
  await ensureListener();
  const done = new Promise<void>((resolve, reject) => waiters.set(taskId, { onProgress, resolve, reject }));
  await invoke("download_start", { request: { jobId: taskId, url, headers, dest, cacheKey, parts } });
  return done;
}

export function setMaxConcurrent(value: number): number {
  maxConcurrent = Math.min(3, Math.max(1, Math.round(value) || 1));
  pump();
  return maxConcurrent;
}

export function getMaxConcurrent(): number {
  return maxConcurrent;
}

export function publicJob(job: Job) {
  const queued = order.filter((id) => jobs.get(id)?.status === "queued");
  const position = queued.indexOf(job.id);
  const { skipDuplicates: _skip, playlistTitle: _title, ...rest } = job;
  return { ...rest, jobId: job.id, queuePosition: position >= 0 ? position + 1 : null };
}

export function listJobs() {
  return { jobs: order.map((id) => jobs.get(id)).filter((job): job is Job => Boolean(job)).map(publicJob).reverse(), active, maxConcurrent };
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function enqueue(options: { url: string; platform: string; format: Format; quality: string; title: string | null; playlist: boolean; playlistItems: number[] | null; playlistTitle: string | null; skipDuplicates: boolean; section: { start: number; end: number } | null }): Job {
  const job: Job = {
    id: crypto.randomUUID(),
    title: options.title || options.playlistTitle || options.url,
    url: options.url,
    platform: options.platform,
    format: options.format,
    quality: options.quality,
    isPlaylist: options.playlist,
    createdAt: Date.now(),
    finishedAt: null,
    status: "queued",
    items: [],
    skipped: 0,
    playlistItems: options.playlistItems,
    progress: { percent: 0, speed: null, eta: null, current: null, total: null, message: "En cola" },
    lastLog: null,
    skipDuplicates: options.skipDuplicates,
    playlistTitle: options.playlistTitle,
    section: options.section
  };
  jobs.set(job.id, job);
  order.push(job.id);
  pump();
  return job;
}

function pump() {
  while (active < maxConcurrent) {
    const next = order.map((id) => jobs.get(id)).find((job) => job?.status === "queued");
    if (!next) return;
    active += 1;
    next.status = "downloading";
    void run(next).finally(() => { active -= 1; pump(); });
  }
}

function extensionFor(mime: string | null, video: boolean): string {
  if (video) return "mp4";
  if (/mpeg/.test(mime ?? "")) return "mp3";
  if (/webm/.test(mime ?? "")) return "webm";
  return "m4a";
}

function speedText(bytesPerSecond: number): string {
  return bytesPerSecond > 1_048_576 ? `${(bytesPerSecond / 1_048_576).toFixed(1)} MB/s` : `${Math.round(bytesPerSecond / 1024)} KB/s`;
}

async function downloadOne(job: Job, entry: { url: string; title: string | null; artist: string | null; cover: string | null; duration: number | null }, item: Item, count: { done: number; total: number }): Promise<string | null> {
  const video = job.format === "mp4";
  const direct = await resolveDirect(entry.url, video ? "video" : "audio");
  // HLS (SoundCloud): se bajan los trozos y se juntan en un solo archivo.
  const hls = direct.hls ? await hlsParts(direct.url) : null;
  const title = direct.title ?? entry.title ?? "Sin título";
  const artist = direct.artist ?? entry.artist;
  const extension = hls ? (hls.fragmentedMp4 || /mp4|aac/.test(direct.mime ?? "") ? "m4a" : "mp3") : extensionFor(direct.mime, video);
  const filename = `${safeName(artist ? `${artist} - ${title}` : title)}.${extension}`;
  const relative = job.isPlaylist && job.playlistTitle ? `${safeName(job.playlistTitle)}/${filename}` : filename;
  const { documents } = await paths();
  const dest = `${documents}/${relative}`;
  item.title = title;
  if (job.skipDuplicates && await invoke<boolean>("fs_exists", { path: dest }).catch(() => false)) {
    item.status = "skipped";
    item.percent = 100;
    job.skipped += 1;
    return null;
  }
  const started = Date.now();
  await nativeDownload(`${job.id}:${item.index}`, direct.url, direct.headers, dest, hls ? null : direct.key, (received, total) => {
    item.percent = total ? Math.min(99, Math.round((received / total) * 100)) : item.percent;
    const elapsed = Math.max(0.5, (Date.now() - started) / 1000);
    const speed = received / elapsed;
    job.progress = {
      ...job.progress,
      percent: Math.round(((count.done + item.percent / 100) / count.total) * 100),
      speed: speedText(speed),
      eta: total ? `${Math.max(0, Math.round((total - received) / Math.max(1, speed)))} s` : null,
      message: count.total > 1 ? `Descargando ${count.done + 1} de ${count.total}: ${title}` : `Descargando ${title}`
    };
  }, hls?.parts ?? []);
  item.percent = 100;
  item.status = "done";
  await writeMeta(relative, { title, artist, album: job.isPlaylist ? job.playlistTitle : null, durationSeconds: direct.duration ? Math.round(direct.duration) : entry.duration, cover: direct.thumbnail ?? entry.cover, sourceUrl: entry.url, codec: extension === "m4a" ? "AAC" : extension.toUpperCase(), bitrateKbps: direct.bitrate ? Math.round(direct.bitrate / 1000) : null }).catch(() => undefined);
  const cover = direct.thumbnail ?? entry.cover;
  if (cover && !video) {
    forgetCover(relative);
    await nativeDownload(`${job.id}:${item.index}:cover`, cover, [], await coverPath(relative), null, () => undefined).catch(() => undefined);
  }
  return relative;
}

async function run(job: Job) {
  const notes: string[] = [];
  if (job.format === "mp3" || job.format === "flac" || job.format === "opus") notes.push("En iPhone no se convierte: se guarda el audio original (M4A/AAC o MP3).");
  if (job.section) notes.push("El recorte no está disponible en iPhone: se guarda la canción entera.");
  try {
    let entries: Array<{ index: number; url: string; title: string | null; artist: string | null; cover: string | null; duration: number | null }> = [];
    if (job.isPlaylist) {
      job.progress = { ...job.progress, message: "Leyendo la lista…" };
      const info = await metadata(job.url, true);
      job.playlistTitle ??= info.playlistTitle;
      if (job.title === job.url && info.playlistTitle) job.title = info.playlistTitle;
      const chosen = info.playlistEntries.filter((entry: Entry) => entry.sourceUrl && (!job.playlistItems || job.playlistItems.includes(entry.index)));
      entries = chosen.map((entry) => ({ index: entry.index, url: entry.sourceUrl as string, title: entry.title, artist: entry.uploader, cover: entry.thumbnailUrl, duration: entry.durationSeconds }));
    } else {
      entries = [{ index: 1, url: job.url, title: job.title === job.url ? null : job.title, artist: null, cover: null, duration: null }];
    }
    const files: Array<{ filename: string; downloadUrl: string }> = [];
    const errors: string[] = [];
    const count = { done: 0, total: entries.length };
    job.progress = { ...job.progress, total: entries.length, current: 0 };
    for (const entry of entries) {
      if (job.status !== "downloading") return;
      const item: Item = { index: entry.index, title: entry.title, percent: 0, status: "downloading" };
      job.items.push(item);
      job.progress = { ...job.progress, current: count.done + 1 };
      try {
        const relative = await downloadOne(job, entry, item, count);
        if (relative) files.push({ filename: relative.split("/").pop() as string, downloadUrl: `/api/library/stream/${encodeId(relative)}` });
        if (relative && !job.isPlaylist && job.title === job.url) job.title = item.title ?? job.title;
      } catch (error) {
        if (job.status !== "downloading") return;
        const message = error instanceof Error ? error.message : String(error);
        if (!job.isPlaylist) throw error;
        errors.push(`${entry.title ?? entry.url}: ${message}`);
        item.status = "skipped";
        job.skipped += 1;
      }
      count.done += 1;
    }
    if (files.length === 0 && job.skipped > 0 && errors.length === 0) {
      job.status = "completed";
      job.result = { message: "Ya estaba en tu biblioteca.", files: [] };
    } else if (files.length === 0 && errors.length > 0) {
      throw new Error(errors[0]);
    } else {
      job.status = "completed";
      job.result = { message: [`${files.length} archivo(s) guardado(s) en Archivos › En mi iPhone › AntiTube.`, ...notes, errors.length ? `${errors.length} canción(es) no se pudieron bajar.` : ""].filter(Boolean).join(" "), files };
    }
    job.progress = { ...job.progress, percent: 100, speed: null, eta: null, message: "Completada" };
  } catch (error) {
    if (job.status !== "downloading") return;
    job.status = "failed";
    const message = error instanceof Error ? error.message : String(error);
    job.error = { error: "Descarga fallida", message };
    job.lastLog = message;
    job.progress = { ...job.progress, message };
  } finally {
    if (job.status !== "paused" && job.status !== "queued") job.finishedAt = Date.now();
  }
}

function cancelNative(job: Job) {
  for (const item of job.items) {
    void invoke("download_cancel", { jobId: `${job.id}:${item.index}` }).catch(() => undefined);
    const waiter = waiters.get(`${job.id}:${item.index}`);
    if (waiter) { waiters.delete(`${job.id}:${item.index}`); waiter.reject(new Error("cancelada")); }
  }
}

export function jobAction(id: string, action: "pause" | "resume" | "cancel" | "delete"): Job | null {
  const job = jobs.get(id);
  if (!job) return null;
  if (action === "pause" && (job.status === "downloading" || job.status === "queued")) {
    job.status = "paused";
    cancelNative(job);
    job.progress = { ...job.progress, message: "En pausa" };
  } else if (action === "resume" && (job.status === "paused" || job.status === "failed" || job.status === "cancelled")) {
    job.status = "queued";
    job.items = [];
    job.skipped = 0;
    job.error = undefined;
    job.progress = { percent: 0, speed: null, eta: null, current: null, total: null, message: "En cola" };
    job.skipDuplicates = true;
    pump();
  } else if (action === "cancel" && job.status !== "completed") {
    job.status = "cancelled";
    cancelNative(job);
    job.finishedAt = Date.now();
    job.progress = { ...job.progress, message: "Cancelada" };
  } else if (action === "delete") {
    if (job.status === "downloading" || job.status === "queued") { job.status = "cancelled"; cancelNative(job); }
    jobs.delete(id);
    order.splice(order.indexOf(id), 1);
  }
  return job;
}

export function clearFinished() {
  for (const id of [...order]) {
    const job = jobs.get(id);
    if (job && ["completed", "failed", "cancelled"].includes(job.status)) { jobs.delete(id); order.splice(order.indexOf(id), 1); }
  }
}
