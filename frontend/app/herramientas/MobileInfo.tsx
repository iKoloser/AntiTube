"use client";

import { useEffect, useState } from "react";
import { api } from "../runtime";

/** Ajustes de la app de iPhone: dónde se guarda la música y qué cambia respecto al PC. */
export default function MobileInfo() {
  const [parallel, setParallel] = useState(2);

  useEffect(() => {
    void api<{ maxConcurrent?: number }>("/api/settings").then((data) => { if (data.maxConcurrent) setParallel(data.maxConcurrent); }).catch(() => undefined);
  }, []);

  async function changeParallel(value: number) {
    setParallel(value);
    await api("/api/settings/concurrency", { body: { maxConcurrent: value } }).catch(() => undefined);
  }

  return <section className="settings-card">
    <div className="setup-card-head"><div><p className="setup-kicker">iPhone</p><h2>AntiTube en el iPhone</h2></div></div>
    <div className="settings-row">
      <div><strong>Dónde está tu música</strong><p>En la app Archivos › En mi iPhone › AntiTube. Lo que copies ahí (MP3, M4A, FLAC, WAV…) también aparece en tu biblioteca.</p></div>
    </div>
    <div className="settings-row">
      <div><strong>Descargas a la vez</strong><p>Con datos móviles, mejor una.</p></div>
      <div className="parallel-picker">{[1, 2, 3].map((value) => <button key={value} type="button" className={parallel === value ? "active" : ""} onClick={() => void changeParallel(value)}>{value}</button>)}</div>
    </div>
    <p className="settings-note">El iPhone no puede convertir audio: se guarda en su formato original (M4A/AAC de YouTube, MP3 de SoundCloud, Bandcamp y Audius). Los vídeos de YouTube se guardan en la calidad que ya trae el audio junto (normalmente 360p). Reconocer canciones aún no está disponible en el iPhone.</p>
  </section>;
}
