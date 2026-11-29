// Keeps the app shell available when the host is briefly unreachable. Never caches /v1 data.
const SHELL = ['/', '/app.js', '/app.css', '/tokens.css', '/icon.svg', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open('cortex-shell-1').then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/v1') || !SHELL.includes(url.pathname)) return;
  e.respondWith(fetch(e.request).then((res) => { const copy = res.clone(); caches.open('cortex-shell-1').then((c) => c.put(e.request, copy)); return res; }).catch(() => caches.match(e.request)));
});
