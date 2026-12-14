// Peiro offline helper: always try the network first so players get the newest game, fall back to the last copy.
const CACHE = 'peiro-v6';
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).pathname === '/ws') return;
  e.respondWith(fetch(req, { cache: 'no-store' }).then(res => {
    if (res.ok && new URL(req.url).origin === self.location.origin) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match(req)));
});
