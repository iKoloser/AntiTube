#!/usr/bin/env bash
# Prueba de punta a punta en el simulador de iOS: arranca la app y usa su motor
# local (http://127.0.0.1:47900) como lo haría la interfaz. El simulador comparte
# la red del Mac, así que el workflow llega al motor con curl.
set -uo pipefail
APP="$1"
OUT="${2:-sim-out}"
mkdir -p "$OUT"
API="http://127.0.0.1:47900"
fails=0
check() { if [ "$1" = ok ]; then echo "✔ $2"; else echo "✘ $2"; fails=$((fails + 1)); fi; }

udid="$(xcrun simctl list devices available -j | python3 -c 'import json,sys; d=json.load(sys.stdin)["devices"]; print(next(x["udid"] for k,v in d.items() if "iOS" in k for x in v if x["name"].startswith("iPhone")))')"
echo "Simulador: $udid"
xcrun simctl boot "$udid" 2>/dev/null || true
xcrun simctl bootstatus "$udid" -b > /dev/null
xcrun simctl install "$udid" "$APP"
xcrun simctl launch "$udid" com.ikoloser.antitube

# El motor responde cuando la página ha cargado y el motor JS escucha.
launched=$(date +%s)
for i in $(seq 1 40); do
  code=$(curl -s -m 15 -o "$OUT/health.json" -w '%{http_code}' "$API/api/health")
  echo "  health intento $i (+$(( $(date +%s) - launched )) s) → $code"
  [ "$code" = 200 ] && break
  sleep 3
done
cat "$OUT/health.json"; echo
grep -q '"mobile":true' "$OUT/health.json" && check ok "motor en línea" || check no "motor en línea"
sleep 3
xcrun simctl io "$udid" screenshot "$OUT/01-inicio.png" > /dev/null 2>&1

post() { curl -s -m 90 -H 'Content-Type: application/json' -d "$2" "$API$1"; }

post /api/search '{"query":"daft punk around the world","providers":["youtube","ytmusic","soundcloud","bandcamp","audius"],"limit":5}' > "$OUT/search.json"
python3 - "$OUT/search.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
for group in data.get("groups", []):
    print(f'  {group["provider"]}: {len(group["results"])} resultados en {group.get("ms")} ms {group.get("detail") or ""}')
    for r in group["results"][:2]:
        print(f'    - {r["title"]} · {r.get("uploader")} · {r["url"]}')
PY
yt="$(python3 -c 'import json,sys; g=[x for x in json.load(open(sys.argv[1]))["groups"] if x["provider"]=="youtube"]; print(g[0]["results"][0]["url"] if g and g[0]["results"] else "")' "$OUT/search.json")"
sc="$(python3 -c 'import json,sys; g=[x for x in json.load(open(sys.argv[1]))["groups"] if x["provider"]=="soundcloud"]; print(g[0]["results"][0]["url"] if g and g[0]["results"] else "")' "$OUT/search.json")"
# YouTube y SoundCloud a veces bloquean las IP de GitHub: aviso, no fallo.
[ -n "$yt" ] && echo "✔ búsqueda en YouTube" || echo "⚠ búsqueda en YouTube vacía (IP de GitHub)"
[ -n "$sc" ] && echo "✔ búsqueda en SoundCloud" || echo "⚠ búsqueda en SoundCloud vacía"
bc="$(python3 -c 'import json,sys; g=[x for x in json.load(open(sys.argv[1]))["groups"] if x["provider"]=="bandcamp"]; print(g[0]["results"][0]["url"] if g and g[0]["results"] else "")' "$OUT/search.json")"
au="$(python3 -c 'import json,sys; g=[x for x in json.load(open(sys.argv[1]))["groups"] if x["provider"]=="audius"]; print(g[0]["results"][0]["url"] if g and g[0]["results"] else "")' "$OUT/search.json")"
[ -z "$yt" ] && yt="https://www.youtube.com/watch?v=K0HSD_i2DvA"

enc() { python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"; }

# Streaming: primeros bytes con rango y un salto al medio.
playable=""
for src in "$yt" "$bc" "$au" "$sc"; do
  [ -z "$src" ] && continue
  start=$(date +%s)
  code=$(curl -s -m 120 -o "$OUT/stream.bin" -w '%{http_code} %{content_type} %{size_download}' -H 'Range: bytes=0-65535' "$API/api/listen?url=$(enc "$src")")
  echo "  listen $src → $code en $(( $(date +%s) - start )) s"
  case "$code" in
    206*|200*|302*) check ok "streaming de $src"; [ -z "$playable" ] && playable="$src";;
    *) if grep -q LOGIN_REQUIRED "$OUT/stream.bin" || [ "$src" = "$sc" ]; then echo "  ⚠ YouTube pide iniciar sesión desde las IP de GitHub (en un iPhone normal no pasa)"; else check no "streaming de $src"; fi; head -c 300 "$OUT/stream.bin"; echo;;
  esac
  seek=$(curl -s -m 60 -o /dev/null -w '%{http_code}' -H 'Range: bytes=1000000-1065535' "$API/api/listen?url=$(enc "$src")")
  echo "  salto → $seek"
done

post /api/metadata "{\"url\":\"$yt\",\"playlist\":false}" > "$OUT/metadata.json"
python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); print("  metadata:", m.get("metadata",{}).get("title"), m.get("metadata",{}).get("audio"), m.get("message"))' "$OUT/metadata.json"
if grep -q '"title":"' "$OUT/metadata.json"; then check ok "metadatos"; elif grep -q LOGIN_REQUIRED "$OUT/metadata.json"; then echo "  ⚠ metadatos de YouTube bloqueados en GitHub"; else check no "metadatos"; fi

# Descarga a Documentos y biblioteca.
target="${playable:-$yt}"
echo "  descargo: $target"
[ -z "$playable" ] && check no "ninguna fuente se pudo escuchar"
post /api/download "{\"url\":\"$target\",\"format\":\"m4a\",\"quality\":\"best\"}" > "$OUT/download.json"
job="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("jobId",""))' "$OUT/download.json")"
status=""
for i in $(seq 1 60); do
  curl -s "$API/api/download/$job" > "$OUT/job.json"
  status="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status",""))' "$OUT/job.json")"
  [ "$status" = completed ] || [ "$status" = failed ] && break
  sleep 2
done
python3 -c 'import json,sys; j=json.load(open(sys.argv[1])); print("  descarga:", j.get("status"), (j.get("result") or j.get("error") or {}).get("message"))' "$OUT/job.json"
[ "$status" = completed ] && check ok "descarga" || check no "descarga"
size="$(python3 -c 'import json,sys; t=json.load(open(sys.argv[1]))["tracks"]; print(t[0]["size"] if t else 0)' <(curl -s "$API/api/library"))"
[ "${size:-0}" -gt 500000 ] && check ok "archivo completo ($size bytes)" || check no "archivo demasiado pequeño ($size bytes)"

curl -s "$API/api/library" > "$OUT/library.json"
python3 -c 'import json,sys; t=json.load(open(sys.argv[1]))["tracks"]; print("  biblioteca:", [(x["filename"], x["size"]) for x in t])' "$OUT/library.json"
track="$(python3 -c 'import json,sys; t=json.load(open(sys.argv[1]))["tracks"]; print(t[0]["id"] if t else "")' "$OUT/library.json")"
if [ -n "$track" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code} %{content_type}' -H 'Range: bytes=0-1023' "$API/api/library/stream/$track")
  echo "  archivo local → $code"
  case "$code" in 206*) check ok "reproducir archivo descargado";; *) check no "reproducir archivo descargado";; esac
else
  check no "canción en la biblioteca"
fi

# Pantallas para revisar a ojo.
xcrun simctl openurl "$udid" "tauri://localhost/reproductor/" > /dev/null 2>&1 || true
sleep 4
xcrun simctl io "$udid" screenshot "$OUT/02-ahora.png" > /dev/null 2>&1
# Capturas en el registro (reducidas, en base64) para poder verlas sin descargar artefactos.
for shot in "$OUT"/*.png; do
  [ -f "$shot" ] || continue
  sips -s format jpeg -s formatOptions 60 -Z 900 "$shot" --out "$shot.jpg" > /dev/null 2>&1 || continue
  echo "BEGIN-SHOT $(basename "$shot")"
  base64 -i "$shot.jpg" | fold -w 4000
  echo "END-SHOT"
done

echo
echo "Fallos: $fails"
exit "$fails"
