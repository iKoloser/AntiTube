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
for i in $(seq 1 60); do
  curl -sf "$API/api/health" > "$OUT/health.json" && break
  sleep 2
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
    print(f'  {group["provider"]}: {len(group["results"])} resultados {group.get("error") or ""}')
    for r in group["results"][:2]:
        print(f'    - {r["title"]} · {r.get("uploader")} · {r["url"]}')
PY
yt="$(python3 -c 'import json,sys; g=[x for x in json.load(open(sys.argv[1]))["groups"] if x["provider"]=="youtube"]; print(g[0]["results"][0]["url"] if g and g[0]["results"] else "")' "$OUT/search.json")"
sc="$(python3 -c 'import json,sys; g=[x for x in json.load(open(sys.argv[1]))["groups"] if x["provider"]=="soundcloud"]; print(g[0]["results"][0]["url"] if g and g[0]["results"] else "")' "$OUT/search.json")"
[ -n "$yt" ] && check ok "búsqueda en YouTube" || check no "búsqueda en YouTube"
[ -n "$sc" ] && check ok "búsqueda en SoundCloud" || check no "búsqueda en SoundCloud"
[ -z "$yt" ] && yt="https://www.youtube.com/watch?v=K0HSD_i2DvA"

enc() { python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"; }

# Streaming: primeros bytes con rango y un salto al medio.
for src in "$yt" "$sc"; do
  [ -z "$src" ] && continue
  start=$(date +%s)
  code=$(curl -s -m 120 -o "$OUT/stream.bin" -w '%{http_code} %{content_type} %{size_download}' -H 'Range: bytes=0-65535' "$API/api/listen?url=$(enc "$src")")
  echo "  listen $src → $code en $(( $(date +%s) - start )) s"
  case "$code" in 206*|200*|302*) check ok "streaming de $src";; *) check no "streaming de $src"; head -c 300 "$OUT/stream.bin"; echo;; esac
  seek=$(curl -s -m 60 -o /dev/null -w '%{http_code}' -H 'Range: bytes=1000000-1065535' "$API/api/listen?url=$(enc "$src")")
  echo "  salto → $seek"
done

post /api/metadata "{\"url\":\"$yt\",\"playlist\":false}" > "$OUT/metadata.json"
python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); print("  metadata:", m.get("metadata",{}).get("title"), m.get("metadata",{}).get("audio"), m.get("message"))' "$OUT/metadata.json"
grep -q '"title"' "$OUT/metadata.json" && check ok "metadatos" || check no "metadatos"

# Descarga a Documentos y biblioteca.
post /api/download "{\"url\":\"$yt\",\"format\":\"m4a\",\"quality\":\"best\"}" > "$OUT/download.json"
job="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("jobId",""))' "$OUT/download.json")"
status=""
for i in $(seq 1 60); do
  curl -s "$API/api/download/$job" > "$OUT/job.json"
  status="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status",""))' "$OUT/job.json")"
  [ "$status" = completed ] || [ "$status" = failed ] && break
  sleep 2
done
python3 -c 'import json,sys; j=json.load(open(sys.argv[1])); print("  descarga:", j.get("status"), (j.get("result") or j.get("error") or {}).get("message"))' "$OUT/job.json"
[ "$status" = completed ] && check ok "descarga M4A" || check no "descarga M4A"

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
xcrun simctl spawn "$udid" log show --last 5m --predicate 'process == "AntiTube"' --style compact 2>/dev/null | tail -200 > "$OUT/app.log" || true

echo
echo "Fallos: $fails"
exit "$fails"
