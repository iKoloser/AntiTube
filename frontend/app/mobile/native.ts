/**
 * Puente con la parte nativa (Rust) de la app de iPhone.
 * Solo se usa cuando `isMobileApp()` es cierto.
 */

type Internals = {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  transformCallback: (callback: (event: { payload: unknown }) => void, once?: boolean) => number;
};

function internals(): Internals {
  const value = (window as unknown as { __TAURI_INTERNALS__?: Internals }).__TAURI_INTERNALS__;
  if (!value?.invoke) throw new Error("La parte nativa de la app no está disponible.");
  return value;
}

export function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return internals().invoke(command, args) as Promise<T>;
}

export async function listen<T>(event: string, handler: (payload: T) => void): Promise<void> {
  const tauri = internals();
  const callback = tauri.transformCallback((message) => handler(message.payload as T));
  await tauri.invoke("plugin:event|listen", { event, target: { kind: "Any" }, handler: callback });
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function textToBase64(text: string): string {
  return toBase64(new TextEncoder().encode(text));
}

async function bodyBytes(body: unknown): Promise<Uint8Array | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  return new TextEncoder().encode(String(body));
}

type HttpReply = { status: number; url: string; headers: Array<[string, string]>; body: string };

/**
 * `fetch` sin CORS: la petición la hace Rust. Sirve para YouTube.js y para las
 * APIs de SoundCloud, Bandcamp y Audius, que no admiten peticiones del navegador.
 */
export async function nativeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const isRequest = typeof Request !== "undefined" && input instanceof Request;
  const url = isRequest ? (input as Request).url : input instanceof URL ? input.toString() : String(input);
  const method = (init?.method ?? (isRequest ? (input as Request).method : "GET")).toUpperCase();
  // Las cabeceras de `init` (un Headers suelto) conservan User-Agent, Origin, Cookie…
  const headers: Array<[string, string]> = [];
  const source = init?.headers ?? (isRequest ? (input as Request).headers : undefined);
  if (source) new Headers(source as HeadersInit).forEach((value, name) => headers.push([name, value]));
  let body: Uint8Array | null = null;
  if (method !== "GET" && method !== "HEAD") {
    body = init?.body !== undefined && init?.body !== null ? await bodyBytes(init.body) : isRequest ? new Uint8Array(await (input as Request).clone().arrayBuffer()) : null;
  }
  if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const reply = await invoke<HttpReply>("http_request", { method, url, headers, body: body ? toBase64(body) : null });
  const responseHeaders = new Headers();
  for (const [name, value] of reply.headers) {
    try { responseHeaders.append(name, value); } catch { /* cabecera no válida en el navegador */ }
  }
  const empty = reply.status === 204 || reply.status === 304 || method === "HEAD";
  const response = new Response(empty ? null : (fromBase64(reply.body) as Uint8Array<ArrayBuffer>), { status: reply.status < 200 || reply.status > 599 ? 502 : reply.status, headers: responseHeaders });
  Object.defineProperty(response, "url", { value: reply.url });
  return response;
}

export async function getText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await nativeFetch(url, { headers });
  if (!response.ok) throw new Error(`${new URL(url).hostname} respondió ${response.status}`);
  return response.text();
}

export async function getJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await nativeFetch(url, init);
  if (!response.ok) throw new Error(`${new URL(url).hostname} respondió ${response.status}`);
  return await response.json() as T;
}
