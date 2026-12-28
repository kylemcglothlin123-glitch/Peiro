// Peiro offline helper: always try the network first so players get the newest game, fall back to the last copy.
// v80: if the network takes more than 3.5 seconds (server waking up), show the last saved copy right away
// so the game appears fast; the fresh copy still downloads in the background for next time.
const CACHE = 'peiro-v7';
const WAIT = 3500;
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).pathname === '/ws') return;
  const same = new URL(req.url).origin === self.location.origin;
  // v122: the big map files never change for a game version (?v=), so a saved one is used right away. Older versions are thrown out
  if (same && new URL(req.url).pathname.startsWith('/maps/')) {
    e.respondWith(caches.open(CACHE).then(async c => {
      const old = await c.match(req); if (old) return old;
      const res = await fetch(req);
      if (res.ok) { const copy = res.clone(); e.waitUntil(c.keys().then(ks => Promise.all(ks.filter(k => new URL(k.url).pathname === new URL(req.url).pathname).map(k => c.delete(k)))).then(() => c.put(req, copy))); }
      return res;
    }));
    return;
  }
  const net = fetch(req, { cache: 'no-store' }).then(res => {
    if (res.ok && same) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy))); }
    return res;
  });
  e.waitUntil(net.catch(() => {}));
  e.respondWith(new Promise(done => {
    let sent = false;
    const send = r => { if (!sent && r) { sent = true; done(r); } };
    const t = same ? setTimeout(() => caches.match(req).then(send), WAIT) : 0;
    net.then(r => { clearTimeout(t); send(r); }).catch(() => { clearTimeout(t); caches.match(req).then(c => { send(c); if (!sent) done(Response.error()); }); });
  }));
});
