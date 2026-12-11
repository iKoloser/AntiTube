import type { Express, Request, Response } from "express";
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import path from "node:path";

/**
 * Conexión desde el iPhone (app de iOS).
 *
 * El motor de escritorio solo escucha en 127.0.0.1. Si el usuario activa
 * «Conectar el iPhone» en Ajustes, se abre un segundo puerto en la red local
 * (REMOTE_PORT) con su propia puerta de entrada:
 *
 * - El iPhone se empareja con un PIN de 6 cifras (POST /api/remote/pair) y
 *   recibe un token largo.
 * - Después usa como dirección del motor `http://IP:PUERTO/t/<token>`; aquí se
 *   quita ese prefijo y la petición sigue al mismo Express que usa el PC.
 * - La IP que presenta un token válido queda autorizada unas horas: así
 *   funcionan también las redirecciones del streaming (que no llevan prefijo).
 * - Las rutas de configuración (/api/remote/*) nunca se sirven por la red.
 */

export const REMOTE_PORT = Number(process.env.ANTITUBE_REMOTE_PORT ?? 47800);
const TRUST_MS = 12 * 60 * 60 * 1000;
const PAIR_LIMIT = 10;
const PAIR_WINDOW_MS = 15 * 60 * 1000;
const MOBILE_ORIGINS = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "capacitor://localhost"]);

type RemoteConfig = { enabled: boolean; pin: string; token: string };

let config: RemoteConfig = { enabled: false, pin: newPin(), token: newToken() };
let server: Server | null = null;
let lastError: string | null = null;
const trusted = new Map<string, number>();
const pairAttempts = new Map<string, { count: number; resetAt: number }>();

function newPin(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function newToken(): string {
  return randomBytes(24).toString("hex");
}

function configPath(): string {
  return path.join(path.resolve(process.env.ANTITUBE_DATA_DIR ?? "."), "remote.json");
}

async function save(): Promise<void> {
  await mkdir(path.dirname(configPath()), { recursive: true });
  await writeFile(configPath(), JSON.stringify(config, null, 2));
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function clientIp(request: IncomingMessage): string {
  return (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}

function corsHeaders(request: IncomingMessage, response: ServerResponse): void {
  const origin = request.headers.origin;
  if (origin && MOBILE_ORIGINS.has(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin");
  }
}

function sendJson(request: IncomingMessage, response: ServerResponse, status: number, body: unknown): void {
  corsHeaders(request, response);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    request.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (data.length > 4096) request.destroy();
    });
    request.on("end", () => resolve(data));
    request.on("error", () => resolve(""));
  });
}

async function pair(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const ip = clientIp(request);
  const now = Date.now();
  const previous = pairAttempts.get(ip);
  const attempt = previous && previous.resetAt > now ? previous : { count: 0, resetAt: now + PAIR_WINDOW_MS };
  if (attempt.count >= PAIR_LIMIT) {
    sendJson(request, response, 429, { message: "Demasiados intentos. Espera unos minutos." });
    return;
  }
  let pin = "";
  try {
    pin = String((JSON.parse(await readBody(request)) as { pin?: unknown }).pin ?? "").replace(/\D/g, "");
  } catch {
    pin = "";
  }
  if (!same(pin, config.pin)) {
    attempt.count += 1;
    pairAttempts.set(ip, attempt);
    sendJson(request, response, 401, { message: "El PIN no es correcto. Míralo en AntiTube del PC: Ajustes › Conectar el iPhone." });
    return;
  }
  pairAttempts.delete(ip);
  trusted.set(ip, now + TRUST_MS);
  sendJson(request, response, 200, { token: config.token });
}

function handler(app: Express) {
  return (request: IncomingMessage, response: ServerResponse) => {
    const url = request.url ?? "/";
    const ip = clientIp(request);

    // Preflight CORS: sin datos, se contesta aquí mismo.
    if (request.method === "OPTIONS") {
      corsHeaders(request, response);
      response.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", String(request.headers["access-control-request-headers"] ?? "Content-Type"));
      response.statusCode = 204;
      response.end();
      return;
    }
    if (url === "/api/health" || url.startsWith("/api/health?")) {
      sendJson(request, response, 200, { status: "ok", service: "antitube-backend", remote: true });
      return;
    }
    if (url === "/api/remote/pair" && request.method === "POST") {
      void pair(request, response);
      return;
    }

    let rest = url;
    const prefixed = /^\/t\/([a-f0-9]+)(\/.*)?$/i.exec(url);
    if (prefixed) {
      if (!same(prefixed[1], config.token)) {
        sendJson(request, response, 401, { message: "Este iPhone ya no está emparejado. Vuelve a introducir el PIN." });
        return;
      }
      trusted.set(ip, Date.now() + TRUST_MS);
      rest = prefixed[2] ?? "/";
    } else if ((trusted.get(ip) ?? 0) < Date.now()) {
      sendJson(request, response, 401, { message: "Empareja el iPhone con el PIN de AntiTube." });
      return;
    }

    // La configuración de la conexión remota solo se toca desde el propio PC.
    if (rest.startsWith("/api/remote") || rest.startsWith("/api/desktop/")) {
      sendJson(request, response, 403, { message: "Solo disponible en el PC." });
      return;
    }
    request.url = rest;
    app(request as never, response as never);
  };
}

function start(app: Express): void {
  if (server) return;
  lastError = null;
  const instance = createServer(handler(app));
  instance.on("error", (error: NodeJS.ErrnoException) => {
    lastError = error.code === "EADDRINUSE" ? `El puerto ${REMOTE_PORT} está ocupado por otro programa.` : error.message;
    server = null;
  });
  instance.listen(REMOTE_PORT, "0.0.0.0");
  server = instance;
}

function stop(): void {
  server?.close();
  server?.closeAllConnections?.();
  server = null;
  trusted.clear();
}

/** Direcciones IPv4 de la red local de este PC (Wi-Fi, Ethernet). */
function lanAddresses(): string[] {
  const result: string[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (/vethernet|virtualbox|vmware|wsl|docker|loopback|hyper-v/i.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) result.push(entry.address);
    }
  }
  return result;
}

function status() {
  return {
    enabled: config.enabled,
    listening: Boolean(server?.listening),
    port: REMOTE_PORT,
    pin: config.pin,
    addresses: lanAddresses(),
    error: lastError
  };
}

/** Carga la configuración guardada y, si estaba activada, abre el puerto de la red local. */
export async function initRemote(app: Express): Promise<void> {
  try {
    const saved = JSON.parse(await readFile(configPath(), "utf8")) as Partial<RemoteConfig>;
    config = {
      enabled: saved.enabled === true,
      pin: typeof saved.pin === "string" && /^\d{6}$/.test(saved.pin) ? saved.pin : newPin(),
      token: typeof saved.token === "string" && /^[a-f0-9]{32,}$/.test(saved.token) ? saved.token : newToken()
    };
  } catch {
    await save().catch(() => undefined);
  }
  if (config.enabled) start(app);

  // Rutas locales (puerto 127.0.0.1 del PC) para la tarjeta de Ajustes.
  app.get("/api/remote", (_request: Request, response: Response) => {
    response.json(status());
  });
  app.post("/api/remote", async (request: Request, response: Response) => {
    const enabled = request.body?.enabled === true;
    config.enabled = enabled;
    if (enabled) start(app); else stop();
    await save();
    // Da tiempo a que el puerto se abra (o falle) antes de contestar.
    setTimeout(() => response.json(status()), 300);
  });
  // Un PIN nuevo y un token nuevo: los iPhone emparejados tendrán que volver a emparejarse.
  app.post("/api/remote/reset", async (_request: Request, response: Response) => {
    config.pin = newPin();
    config.token = newToken();
    trusted.clear();
    await save();
    response.json(status());
  });
}
