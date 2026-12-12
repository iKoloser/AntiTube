// AntiTube para iPhone: se ejecuta antes de cada página.
// __ANTITUBE_API_URL__ (puesto justo antes) apunta al motor local de la app.
(function () {
  if (window.top !== window) return;
  window.__ANTITUBE_MOBILE__ = true;

  // Los enlaces externos (YouTube, Spotify…) se abren en Safari.
  document.addEventListener("click", function (event) {
    var anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!anchor) return;
    var url = new URL(anchor.href, location.href);
    if (url.origin !== location.origin && /^https?:$/.test(url.protocol) && url.hostname !== "127.0.0.1") {
      event.preventDefault();
      location.href = url.href;
    }
  }, true);
})();
