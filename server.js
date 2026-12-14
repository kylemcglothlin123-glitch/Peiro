// Peiro game server: serves the game and runs live lobbies over WebSockets.
// Public lobbies fill up automatically (up to MAX players each); lobby codes make private ones.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const GAME_VER = 8;          // must match GAME_VER in public/index.html; older games are told to reload
const MAX = 6;               // players per lobby (one sky island each)
const MAX_MSG = 4096;        // bytes per message
const MAX_RATE = 40;         // messages per second per player
// Owner panel: only someone who knows the Sky Crown code sees lobby stats (only its SHA-256 is stored here).
const ADMIN_HASHES = new Set(['32e894972c4d134a34f33ad9f727245a0f3698d5ee0098655b5dcee9af0d88b0']);
// Bans and removed roles. Saved to data/mod.json; Render's free plan wipes this file on redeploys and restarts.
const DATA = path.join(__dirname, 'data', 'mod.json');
// Bans go by device id, not IP, so people sharing wifi with a banned player (or you) aren't hit.
let MOD = { bans: [], revoked: {} };
try { MOD = Object.assign(MOD, JSON.parse(fs.readFileSync(DATA, 'utf8'))); } catch {}
function saveMod() { try { fs.mkdirSync(path.dirname(DATA), { recursive: true }); fs.writeFileSync(DATA, JSON.stringify(MOD)); } catch {} }
const isBanned = c => !!(c.did && MOD.bans.includes(c.did));
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/version') { res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-cache' }); return res.end('peiro v' + GAME_VER); }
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
  else if (members(name).size >= MAX) { send(c, { t: 'full', lobby: name }); name = publicLobby(); }
  c.lobby = name;
  const set = members(name);
  // give each player their own sky island (0-5): keep their usual one if it's free
  const used = new Set([...set].map(o => o.slot));
  const pref = Number.isInteger(c.home) ? c.home : -1;
  c.slot = pref >= 0 && !used.has(pref) ? pref : [0, 1, 2, 3, 4, 5].find(i => !used.has(i));
  if (c.slot === undefined) c.slot = 0;
  send(c, { t: 'slot', n: c.slot });
  send(c, { t: 'peers', lobby: name.startsWith('public-') ? 'public' : name, list: [...set].map(o => ({ id: o.id, d: o.state })) });
  set.add(c);
  if (c.state) for (const o of set) if (o !== c) send(o, { t: 'p', id: c.id, d: c.state });
}

wss.on('connection', (c, req) => {
  c.ip = String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();
  c.id = 'p' + (nextId++).toString(36);
  c.state = null; c.lobby = null; c.win = Date.now(); c.n = 0;
  send(c, { t: 'hello', id: c.id, ver: GAME_VER, now: Date.now() });
  c.on('message', raw => {
    const now = Date.now();
    if (now - c.win > 1000) { c.win = now; c.n = 0; }
    if (++c.n > MAX_RATE) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hi') {
      c.v = Number(m.v) || 0;
      c.did = String(m.did || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 32) || null;
      c.home = Number.isInteger(m.home) && m.home >= 0 && m.home < 6 ? m.home : 0;
      if (isBanned(c)) { send(c, { t: 'banned' }); return c.close(); }
      const r = c.did && MOD.revoked[c.did];
      if (r) for (const what of r) send(c, { t: 'revoke', what });
    }
    else if (m.t === 'join') {
      // only up-to-date games with a device id may play online, so bans and panel actions always apply
      if ((c.v || 0) < GAME_VER || !c.did) { send(c, { t: 'reload' }); return c.close(); }
      if (isBanned(c)) { send(c, { t: 'banned' }); return c.close(); }
      join(c, m.lobby);
    }
    else if (m.t === 'act' && c.admin) act(c, m);
    else if (m.t === 'revoked' && c.pendingRevoke) {
      const p = c.pendingRevoke; c.pendingRevoke = null; clearTimeout(p.timer);
      send(p.admin, { t: 'actok', msg: nameOf(c) + (m.what === 'mod' ? ' is not a mod anymore.' : ' is not an owner anymore.') });
    }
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

function findClient(id) { for (const o of wss.clients) if (o.id === id) return o; return null; }
function act(admin, m) {
  if (m.a === 'unbanall') { MOD.bans = []; MOD.revoked = {}; saveMod(); return send(admin, { t: 'actok', msg: 'Everyone is unbanned and roles are restored.' }); }
  const o = findClient(String(m.id || ''));
  if (!o) return send(admin, { t: 'actok', msg: 'That player already left.' });
  const nm0 = nameOf(o);
  if (m.a === 'givemod' || m.a === 'giveowner') {
    const what = m.a === 'givemod' ? 'mod' : 'owner';
    if (o.did && MOD.revoked[o.did]) { MOD.revoked[o.did] = MOD.revoked[o.did].filter(w => w !== what); if (!MOD.revoked[o.did].length) delete MOD.revoked[o.did]; saveMod(); }
    send(o, { t: 'grant', what }); return send(admin, { t: 'actok', msg: nm0 + (what === 'mod' ? ' is a Mod now.' : ' is an Owner now.') });
  }
  if (m.a === 'gift') {
    const x = m.x && typeof m.x === 'object' ? m.x : {};
    const egg = Number.isInteger(x.egg) && x.egg >= 1 && x.egg <= 5 ? x.egg : 0;
    const bird = typeof x.bird === 'string' && /^[a-z]{1,16}$/.test(x.bird) ? x.bird : '';
    if (!egg && !bird) return;
    send(o, { t: 'gift', egg: egg || undefined, bird: bird || undefined });
    return send(admin, { t: 'actok', msg: 'Sent to ' + nm0 + '.' });
  }
  if (o.admin) return send(admin, { t: 'actok', msg: nameOf(o) + ' has your Sky Crown code, so the panel can\'t change them.' });
  const nm = nameOf(o);
  if (m.a === 'kick') { send(o, { t: 'kicked' }); o.close(); return send(admin, { t: 'actok', msg: nm + ' was kicked.' }); }
  if (m.a === 'ban') {
    if (o.did && !MOD.bans.includes(o.did)) MOD.bans.push(o.did);
    saveMod(); send(o, { t: 'banned' }); o.close(); return send(admin, { t: 'actok', msg: nm + ' was banned.' });
  }
  if (m.a === 'unmod' || m.a === 'unowner') {
    const what = m.a === 'unmod' ? 'mod' : 'owner';
    if (o.did) { const r = MOD.revoked[o.did] || (MOD.revoked[o.did] = []); if (!r.includes(what)) r.push(what); saveMod(); }
    send(o, { t: 'revoke', what });
    if (o.pendingRevoke) clearTimeout(o.pendingRevoke.timer);
    o.pendingRevoke = { admin, timer: setTimeout(() => { o.pendingRevoke = null; send(admin, { t: 'actok', msg: nm + ' has an old version of the game. Ask them to reload, then try again.' }); }, 4000) };
    return send(admin, { t: 'actok', msg: 'Removing...' });
  }
}
function nameOf(c) { const n = c.state && typeof c.state.nm === 'string' ? c.state.nm.replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 16) : ''; return n || 'Player ' + c.id.slice(1); }
function roleOf(c) { return c.state && (c.state.ro === 'Owner' || c.state.ro === 'Mod') ? c.state.ro : ''; }
function stats() {
  const list = [];
  for (const [name, set] of lobbies) if (set.size) list.push({ n: name.startsWith('public-') ? 'Public ' + name.slice(7) : name.replace(/^peiro-/, '').toUpperCase(), c: set.size, pub: name.startsWith('public-'),
    players: [...set].slice(0, 40).map(o => ({ id: o.id, nm: nameOf(o), ro: roleOf(o), me: !!o.admin })) });
  list.sort((a, b) => (b.pub - a.pub) || (b.c - a.c));
  return { t: 'stats', total: wss.clients.size, lobbies: list, bans: MOD.bans.length };
}
setInterval(() => { let s = null; for (const c of wss.clients) if (c.admin) send(c, s || (s = stats())); }, 2000);

// drop dead connections
setInterval(() => { for (const c of wss.clients) { if (!c.isAlive) { c.terminate(); continue; } c.isAlive = false; c.ping(); } }, 25000);

server.listen(PORT, () => console.log('Peiro server on port ' + PORT));
