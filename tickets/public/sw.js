// BYO Tickets PWA: сайт устанавливается на экран «Домой». Цены всегда берём из сети,
// без сети показываем экран «Нет интернета». Статику (иконки, шрифты страниц) не кэшируем надолго,
// чтобы после деплоя сразу была новая версия.
const CACHE = "byo-offline-v1";
const OFFLINE = ["/offline.html", "/icons/icon-192.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(OFFLINE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => caches.match("/offline.html")));
});
