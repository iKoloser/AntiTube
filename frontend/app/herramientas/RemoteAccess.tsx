"use client";

import { useEffect, useState } from "react";
import { api, mobileServerKey } from "../runtime";

type RemoteStatus = { enabled: boolean; listening: boolean; port: number; pin: string; addresses: string[]; error: string | null };

/** PC: abre el motor a la red local para que la app de iPhone se conecte con un PIN. */
export function RemoteAccess() {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<RemoteStatus>("/api/remote").then(setStatus).catch(() => undefined);
  }, []);

  async function toggle(enabled: boolean) {
    setBusy(true);
    try { setStatus(await api<RemoteStatus>("/api/remote", { body: { enabled } })); } catch { /* motor sin responder */ }
    setBusy(false);
  }

  async function reset() {
    setBusy(true);
    try { setStatus(await api<RemoteStatus>("/api/remote/reset", { method: "POST" })); } catch { /* motor sin responder */ }
    setBusy(false);
  }

  if (!status) return null;
  const address = status.addresses[0];

  return <section className="settings-card">
    <div className="setup-card-head"><div><p className="setup-kicker">iPhone</p><h2>Conectar el iPhone</h2></div></div>
    <div className="settings-row">
      <div><strong>Permitir la app de iPhone</strong><p>El iPhone usa este PC como motor: busca, reproduce y descarga a través de él. Los dos tienen que estar en la misma Wi-Fi. La primera vez, Windows pregunta si deja pasar a AntiTube por el firewall: marca «Redes privadas».</p></div>
      <label className="switch"><input type="checkbox" checked={status.enabled} disabled={busy} onChange={(event) => void toggle(event.target.checked)} /><span /></label>
    </div>
    {status.enabled && <>
      {status.error && <p className="tools-folder-error">{status.error}</p>}
      <div className="settings-row">
        <div>
          <strong>En el iPhone, escribe</strong>
          <p>Dirección: <code>{address ? `${address}:${status.port}` : "sin red local"}</code>{status.addresses.length > 1 && <small> (o {status.addresses.slice(1).map((item) => `${item}:${status.port}`).join(", ")})</small>}</p>
          <p>PIN: <code className="remote-pin">{status.pin}</code></p>
        </div>
        <button type="button" className="setup-secondary" disabled={busy} onClick={() => void reset()}>PIN nuevo</button>
      </div>
      <p className="settings-note">Un PIN nuevo desconecta los iPhone emparejados hasta que lo vuelvan a escribir.</p>
    </>}
  </section>;
}

/** iPhone: muestra a qué PC está conectada la app y permite cambiarlo. */
export function MobileServer() {
  const [server, setServer] = useState("");

  useEffect(() => {
    const saved = localStorage.getItem(mobileServerKey) ?? "";
    // No enseñamos el token de emparejamiento, solo la dirección del PC.
    setServer(saved.replace(/\/t\/[a-f0-9]+\/?$/i, ""));
  }, []);

  function change() {
    localStorage.removeItem(mobileServerKey);
    window.location.href = "/conectar/index.html";
  }

  return <section className="settings-card">
    <div className="setup-card-head"><div><p className="setup-kicker">iPhone</p><h2>Motor de AntiTube</h2></div></div>
    <div className="settings-row">
      <div><strong>Conectado al PC</strong><p><code>{server || "…"}</code></p><p>Las búsquedas, la música y las descargas pasan por AntiTube del PC. Las descargas se guardan en el PC.</p></div>
      <button type="button" className="setup-secondary" onClick={change}>Cambiar de PC</button>
    </div>
  </section>;
}
