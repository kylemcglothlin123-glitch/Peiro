// Peiro game server: serves the game and runs live lobbies over WebSockets.
// Public lobbies fill up automatically (up to MAX players each); lobby codes make private ones.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX = 16;              // players per public lobby
const MAX_MSG = 4096;        // bytes per message
const MAX_RATE = 40;         // messages per second per player
// Owner panel: only someone who knows the Sky Crown code sees lobby stats (only its SHA-256 is stored here).
const ADMIN_HASHES = new Set(['32e894972c4d134a34f33ad9f727245a0f3698d5ee0098655b5dcee9af0d88b0']);
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (p === '/' || p === '') p = '/index.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MSG });
const lobbies = new Map();   // lobby name -> Set of clients
let nextId = 1;

function send(c, m) { if (c.readyState === 1) c.send(JSON.stringify(m)); }
function members(name) { if (!lobbies.has(name)) lobbies.set(name, new Set()); return lobbies.get(name); }
function publicLobby() {
  for (let i = 1; ; i++) { const n = 'public-' + i; if (members(n).size < MAX) return n; }
}
function leave(c) {
  if (!c.lobby) return;
  const set = lobbies.get(c.lobby);
  if (set) { set.delete(c); for (const o of set) send(o, { t: 'left', id: c.id }); if (!set.size) lobbies.delete(c.lobby); }
  c.lobby = null;
}
function join(c, want) {
  leave(c);
  let name = typeof want === 'string' ? want.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40) : '';
  if (!name || name === 'public') name = publicLobby();
  c.lobby = name;
  const set = members(name);
  send(c, { t: 'peers', lobby: name.startsWith('public-') ? 'public' : name, list: [...set].map(o => ({ id: o.id, d: o.state })) });
  set.add(c);
  if (c.state) for (const o of set) if (o !== c) send(o, { t: 'p', id: c.id, d: c.state });
}

wss.on('connection', c => {
  c.id = 'p' + (nextId++).toString(36);
  c.state = null; c.lobby = null; c.win = Date.now(); c.n = 0;
  send(c, { t: 'hello', id: c.id });
  c.on('message', raw => {
    const now = Date.now();
    if (now - c.win > 1000) { c.win = now; c.n = 0; }
    if (++c.n > MAX_RATE) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'join') join(c, m.lobby);
    else if (m.t === 'admin') {
      if (c.admin || (c.badAdmin || 0) >= 5) return;
      const key = String(m.key || '').toUpperCase().slice(0, 40);
      const ok = ADMIN_HASHES.has(crypto.createHash('sha256').update(key).digest('hex'));
      if (!ok) c.badAdmin = (c.badAdmin || 0) + 1; else c.admin = true;
      send(c, { t: 'admin', ok });
      if (ok) send(c, stats());
    }
    else if (m.t === 'p' && c.lobby && m.d && typeof m.d === 'object') {
      c.state = m.d;
      for (const o of lobbies.get(c.lobby) || []) if (o !== c) send(o, { t: 'p', id: c.id, d: m.d });
    }
  });
  c.on('close', () => leave(c));
  c.isAlive = true; c.on('pong', () => { c.isAlive = true; });
});

function stats() {
  const list = [];
  for (const [name, set] of lobbies) if (set.size) list.push({ n: name.startsWith('public-') ? 'Public ' + name.slice(7) : name.replace(/^peiro-/, '').toUpperCase(), c: set.size, pub: name.startsWith('public-') });
  list.sort((a, b) => (b.pub - a.pub) || (b.c - a.c));
  return { t: 'stats', total: wss.clients.size, lobbies: list };
}
setInterval(() => { let s = null; for (const c of wss.clients) if (c.admin) send(c, s || (s = stats())); }, 2000);

// drop dead connections
setInterval(() => { for (const c of wss.clients) { if (!c.isAlive) { c.terminate(); continue; } c.isAlive = false; c.ping(); } }, 25000);

server.listen(PORT, () => console.log('Peiro server on port ' + PORT));
