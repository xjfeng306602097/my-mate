const CACHE = "my-mate-mobile-v3";
const SHELL = ["/", "/mobile.js", "/mobile.css", "/icon.svg", "/manifest.webmanifest"];
self.addEventListener("install", event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith("my-mate-mobile-") && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())));
// Only public shell files are cached. Chats, approvals and credentials always
// come from the PC, and an offline phone never queues executable commands.
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || !SHELL.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
});
