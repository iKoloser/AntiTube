// AntiTube para iPhone: se ejecuta antes de cada página.
// La interfaz es la misma que la del PC, pero el motor (búsqueda, streaming,
// descargas) corre en AntiTube del PC y se le habla por la red local.
(function () {
  if (window.top !== window) return;
  var SERVER_KEY = "antitube-server";
  window.__ANTITUBE_MOBILE__ = true;

  var onConnectPage = location.pathname.indexOf("/conectar") === 0;
  var server = null;
  try { server = localStorage.getItem(SERVER_KEY); } catch (error) { server = null; }

  if (onConnectPage) return;
  if (!server) {
    location.replace("/conectar/index.html");
    return;
  }
  window.__ANTITUBE_API_URL__ = server;

  // Si el PC no responde (apagado, otra Wi-Fi, PIN cambiado), avisamos con un
  // banner que lleva a la pantalla de conexión.
  function banner(text) {
    var box = document.createElement("a");
    box.href = "/conectar/index.html?error=1";
    box.textContent = text + " Toca para cambiar de PC.";
    box.setAttribute("style", "position:fixed;left:12px;right:12px;top:calc(env(safe-area-inset-top) + 8px);z-index:2147483647;padding:12px 14px;border-radius:12px;background:#3a1212;color:#ffd7d7;font:14px -apple-system,sans-serif;text-decoration:none;box-shadow:0 6px 24px rgba(0,0,0,.5)");
    document.body.appendChild(box);
  }

  function check() {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, 6000);
    fetch(server + "/api/health", { signal: controller ? controller.signal : undefined })
      .then(function (response) {
        clearTimeout(timer);
        if (response.status === 401) banner("Este iPhone ya no está emparejado con el PC.");
        else if (!response.ok) banner("El PC respondió con un error.");
      })
      .catch(function () {
        clearTimeout(timer);
        banner("No se encuentra AntiTube en el PC.");
      });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", check);
  else check();

  // Los enlaces externos (YouTube, Spotify…) se abren en Safari.
  document.addEventListener("click", function (event) {
    var anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!anchor) return;
    var url = new URL(anchor.href, location.href);
    if (url.origin !== location.origin && /^https?:$/.test(url.protocol)) {
      event.preventDefault();
      location.href = url.href;
    }
  }, true);
})();
