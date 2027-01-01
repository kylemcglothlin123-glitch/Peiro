// Peiro game server: serves the game and runs live lobbies over WebSockets.
// Public lobbies fill up automatically (up to MAX players each); lobby codes make private ones.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const GAME_VER = 137;          // must match GAME_VER in public/index.html; older games are told to reload
const MAX = 6;               // players per lobby (one sky island each)
const MAX_MSG = 8192;         // bytes per message
const MAX_RATE = 40;         // messages per second per player
// Owner panel: only someone who knows the Sky Crown code sees lobby stats (only its SHA-256 is stored here).
// v128: ...and a longer code, kept as a slow hash (scrypt).
const ADMIN_STRONG = 'dd2634ed68a4eeaf24fb015d5db535b9650ccc576ec2ffb4883b867c3b9008c2';
function adminKeyOk(key) {
  if (ADMIN_HASHES.has(crypto.createHash('sha256').update(key).digest('hex'))) return true;
  const k = key.replace(/[^A-Z0-9]/g, ''); if (!/^KING[A-Z0-9]{10}$/.test(k)) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(k, 'peiro-owner', 32), Buffer.from(ADMIN_STRONG, 'hex'));
}
const ADMIN_HASHES = new Set(['32e894972c4d134a34f33ad9f727245a0f3698d5ee0098655b5dcee9af0d88b0']);
// Bans and removed roles. Saved to data/mod.json; Render's free plan wipes this file on redeploys and restarts.
const DATA = path.join(__dirname, 'data', 'mod.json');
// Bans go by device id, not IP, so people sharing wifi with a banned player (or you) aren't hit.
let MOD = { race: [], bans: [], banNames: {}, banUntil: {}, banTO: {}, revoked: {}, orders: {}, deliver: {}, done: [], reports: [] };
try { MOD = Object.assign(MOD, JSON.parse(fs.readFileSync(DATA, 'utf8'))); } catch {}
// v63: Content Creators (CC). Only an owner can give it, from the owner panel (no code to find). The server alone decides who shows
// the CC tag: the player's game keeps a signed pass (HMAC of their device id) so it lasts through server restarts, and nobody can make one.
// Set CC_SECRET on Render to keep passes valid forever; without it the key comes from the Render service id (not in this repo).
const CC_KEY = process.env.CC_SECRET || (process.env.RENDER_SERVICE_ID ? 'peiro-cc|' + process.env.RENDER_SERVICE_ID : (MOD.ccKey || (MOD.ccKey = crypto.randomBytes(24).toString('hex'))));
const ccTok = did => crypto.createHmac('sha256', CC_KEY).update('cc|' + did).digest('hex').slice(0, 32);
function ccCheck(c, tok) {
  if (!c.did) return false; if (!MOD.cc) MOD.cc = {}; if (!MOD.ccOff) MOD.ccOff = {};
  tok = String(tok || '').replace(/[^0-9a-f]/g, '').slice(0, 32);
  if (MOD.ccOff[c.did]) { if (tok) send(c, { t: 'ccoff' }); return false; }
  const good = tok.length === 32 && crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(ccTok(c.did)));
  if (!good && !MOD.cc[c.did]) return false;
  if (!MOD.cc[c.did]) { MOD.cc[c.did] = 'Player'; saveMod(); }
  if (!good) send(c, { t: 'grant', what: 'cc', tok: ccTok(c.did), quiet: 1 });
  return true;
}
// v69: Co-Owner role and owner-picked name colours use the same kind of signed pass as CC (what|device id), so they survive server wipes.
const roleTok = (did, what) => crypto.createHmac('sha256', CC_KEY).update(what + '|' + did).digest('hex').slice(0, 32);
// v128: owners and mods have a signed pass too.
const passTok = (did, what) => roleTok(did, 'role:' + what);
function passHi(c, rk) {
  rk = rk && typeof rk === 'object' ? rk : {}; c.pass = {};
  for (const w of ['owner', 'mod']) if (c.did && !(MOD.revoked[c.did] || []).includes(w) && tokOk(rk[w], passTok(c.did, w))) c.pass[w] = true;
}
// the role this player can prove, if any
const provenRole = c => c.admin || (c.pass && c.pass.owner) ? 'owner' : c.pass && c.pass.mod ? 'mod' : '';
const tokOk = (tok, want) => { tok = String(tok || '').replace(/[^0-9a-f]/g, '').slice(0, 32); return tok.length === 32 && crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(want)); };
// ---------- v89: OG Bundle count that survives restarts ----------
// Render's free plan wipes data/mod.json on every restart and update, which used to start the count over (and give out 100 more).
// Now the list of OG players is also kept in every player's save, signed so nobody can change it. After a wipe the players hand it
// back as they connect, and lists are merged, so a player is never counted twice. Entries are scrambled ids, not device ids.
const OG_MAX = 100;
const OG_LIST_MAX = 1200;     // 6 letters each, so the list fits in one message (MAX_MSG)
const ogId = did => crypto.createHmac('sha256', CC_KEY).update('ogid|' + did).digest('base64url').slice(0, 6);
const ogSign = l => crypto.createHmac('sha256', CC_KEY).update('oglist|' + l).digest('hex').slice(0, 32);
const OGS = new Set(Array.isArray(MOD.ogl) ? MOD.ogl : []);
// After a restart, wait a bit before giving new bundles: the first player back may have been away and hold an older, shorter list.
const OG_SETTLE = process.env.OG_SETTLE ? Number(process.env.OG_SETTLE) : 15 * 60 * 1000;
const ogReadyAt = OGS.size ? 0 : Date.now() + OG_SETTLE;
const ogReady = () => ogKnown && Date.now() >= ogReadyAt;
let ogKnown = OGS.size > 0;   // false after a wipe, until a player hands the list back or an OG from before v89 shows up
function ogCount(c) { const wait = ogReady() ? 0 : 1; send(c, { t: 'ogcount', n: OGS.size, left: wait ? -1 : Math.max(0, OG_MAX - OGS.size), wait }); }
function ogList(c) { const l = [...OGS].sort().slice(0, OG_LIST_MAX).join(''); if (l && c.ogl !== l) { c.ogl = l; send(c, { t: 'oglist', l, s: ogSign(l) }); } }
function ogChanged() { MOD.ogl = [...OGS]; saveMod(); for (const o of wss.clients) if (o.ogHi) { ogList(o); ogCount(o); } }
function ogAdd(id) { ogKnown = true; if (OGS.has(id)) return; OGS.add(id); ogChanged(); }
function ogMerge(c, o) {
  if (!o || typeof o.l !== 'string' || !o.l || o.l.length % 6 || o.l.length > OG_LIST_MAX * 6 || !/^[\w-]+$/.test(o.l) || !tokOk(o.s, ogSign(o.l))) return;
  c.ogl = o.l; const n = OGS.size; ogKnown = true;
  for (const id of o.l.match(/.{6}/g)) OGS.add(id);
  if (OGS.size !== n) ogChanged();
}
function ogGive(c) {
  if (!ogReady()) { c.ogWait = true; return; }
  c.ogWait = false; const id = ogId(c.did);
  if (OGS.has(id)) return send(c, { t: 'oggive', n: 0 });   // already on the list but their game never got it
  if (OGS.size < OG_MAX) { ogAdd(id); send(c, { t: 'oggive', n: OGS.size }); }
}
// once the wait is over, new players who are already in the game get theirs without having to rejoin
let ogWasReady = ogReady();
setInterval(() => { if (ogWasReady || !ogReady()) return; ogWasReady = true; for (const c of wss.clients) if (c.ogHi) { if (c.ogWait) ogGive(c); ogCount(c); } }, Math.min(5000, OG_SETTLE)).unref();
function ogHi(c, m) {
  if (!c.did) return;
  ogMerge(c, m.ogl);
  if (m.og) ogAdd(ogId(c.did)); else ogGive(c);
  c.ogHi = true; ogList(c); ogCount(c);
}
const NAME_COLS = ['red', 'orange', 'gold', 'lime', 'teal', 'sky', 'purple', 'pink', 'rainbow'];
function coCheck(c, tok) {
  if (!c.did) return false; if (!MOD.co) MOD.co = {}; if (!MOD.coOff) MOD.coOff = {};
  if (MOD.coOff[c.did]) { if (tok) send(c, { t: 'cooff' }); return false; }
  const good = tokOk(tok, roleTok(c.did, 'co'));
  if (!good && !MOD.co[c.did]) return false;
  if (!MOD.co[c.did]) { MOD.co[c.did] = 'Player'; saveMod(); }
  if (!good) send(c, { t: 'grant', what: 'coowner', tok: roleTok(c.did, 'co'), quiet: 1 });
  return true;
}
function ncCheck(c, nc) {
  if (!c.did || !nc || typeof nc !== 'object') return '';
  const col = String(nc.c || ''); if (!NAME_COLS.includes(col)) return '';
  if (MOD.ncOff && MOD.ncOff[c.did]) { send(c, { t: 'ncoff' }); return ''; }
  return tokOk(nc.t, roleTok(c.did, 'nc:' + col)) ? col : '';
}
// Cash App orders (website only): the game can't check payments, so the owner marks each order paid in the owner panel
const ORDER_ITEMS = { b0: '400 Pecs · $1.99', b1: '1,000 Pecs · $4.99', b2: '2,200 Pecs · $9.99', b3: '5,000 Pecs · $19.99', gold: 'Golden Bundle · $1.99' };
function addOrder(c, o) {
  if (!o || typeof o !== 'object' || !c.did) return;
  const code = String(o.c || '').toUpperCase(); if (!/^P[A-Z0-9]{5}$/.test(code) || !ORDER_ITEMS[o.i]) return;
  if (o.paid) send(c, { t: 'ordack', c: code });
  if (MOD.orders[code] || MOD.done.includes(code)) return;
  if (Object.keys(MOD.orders).length >= 300) return;
  MOD.orders[code] = { c: code, i: o.i, did: c.did, nm: nameOf(c), t: Date.now(), given: !!o.paid }; saveMod();
}
// ---------- v96: players with a lot of Pecs they didn't buy are put on the Reports panel by themselves ----------
// Each game tells the server how many Pecs it has. The server adds up what every player bought (orders the owner confirmed) and what
// owners and mods gave them (owner panel or trading table). Pecs from other players are not excused. That record is also kept in the player's save as a signed pass, so it survives restarts like the OG list.
const PEC_LIMIT = 10000;      // reported when Pecs, minus bought and staff-given Pecs, is more than this
const PEC_AGAIN = 10000;      // after a report is cleared, they need this many more before they are reported again
const ORDER_PECS = { b0: 400, b1: 1000, b2: 2200, b3: 5000 };
const pecTok = (did, b, g) => roleTok(did, 'pecs:' + b + ':' + g);
const pecLedger = did => { if (!MOD.pecs) MOD.pecs = {}; return Object.hasOwn(MOD.pecs, did) ? MOD.pecs[did] : { b: 0, g: 0 }; };
function pecHi(c, o) {
  if (!c.did || !o || typeof o !== 'object' || !Number.isSafeInteger(o.b) || !Number.isSafeInteger(o.g)) return;
  pecLedger(c.did);
  if (!Object.hasOwn(MOD.pecs, c.did) && tokOk(o.t, pecTok(c.did, o.b, o.g))) { MOD.pecs[c.did] = { b: o.b, g: o.g }; saveMod(); }
}
// call when Pecs are handed over (or taken back), while the player is connected
function pecCredit(c, bought, given) {
  if (!c.did || (!bought && !given)) return;
  AC.pecsOk(c, bought + given);
  const l = pecLedger(c.did), b = Math.max(0, l.b + bought), g = l.g + given;
  MOD.pecs[c.did] = { b, g }; saveMod();
  send(c, { t: 'pecrec', b, g, k: pecTok(c.did, b, g) });
}
// Pecs from an owner or mod: a number, 'inf' (infinite) or 'noinf' (infinite turned off, which empties their Pecs)
function pecGiven(c, v) {
  if (v === 'inf') pecCredit(c, 0, 999999999);
  else if (v === 'noinf') pecCredit(c, 0, -pecLedger(c.did).g);
  else if (v > 0) pecCredit(c, 0, v);
}
function sendOrder(c, d) { pecCredit(c, (ORDER_PECS[d.i] || 0) * (d.back ? -1 : 1), 0); send(c, { t: d.back ? 'ordback' : 'ordok', c: d.c, i: d.i }); }
function pecCheck(c, m) {
  if (!c.did || !Number.isFinite(m.n) || rankOf(c) > 0) return;   // owners, co-owners and mods are never reported
  const n = Math.max(0, Math.min(999999999, Math.floor(m.n))), l = pecLedger(c.did), extra = n - l.b - l.g;
  if (extra <= PEC_LIMIT) return;
  if (!MOD.pecOk) MOD.pecOk = {};
  if (Object.hasOwn(MOD.pecOk, c.did) && extra < MOD.pecOk[c.did] + PEC_AGAIN) return;
  const f = v => v.toLocaleString('en-US');
  const tx = '💰 ' + (m.inf ? 'Infinite' : f(n)) + ' Pecs · ' + f(l.b) + ' bought' + (l.g ? ' · ' + f(l.g) + ' given by staff' : '');
  const r = MOD.reports.find(q => q.auto && !q.done && q.tdid === c.did);
  if (r) { if (extra > r.extra) { r.extra = extra; r.tx = tx; r.nm = nameOf(c); r.lobby = c.lobby; saveMod(); } return; }
  repPush({ k: 'rep', auto: 1, extra, by: 'Auto check', nm: nameOf(c), tdid: c.did, trk: 0, lobby: c.lobby, tx, t: Date.now() });
  for (const s of wss.clients) if (rankOf(s) > 0) send(s, { t: 'repnote', msg: '🚩 ' + nameOf(c) + ' has ' + (m.inf ? 'infinite' : f(n)) + ' Pecs (' + f(l.b) + ' bought' + (l.g ? ', ' + f(l.g) + ' given by staff' : '') + '). Check the Reports panel.' });
}
// ---------- v128: anti-cheat (the checks are in anticheat.js) ----------
const AC = require('./anticheat.js')({
  isStaff: c => rankOf(c) > 0,
  warn: (c, tx) => send(c, { t: 'repnote', msg: '⚠️ ' + tx }),
  report: (c, tx) => acReport(c, tx),
  kick(c, min) {
    const nm = nameOf(c);
    if (min && c.did && !MOD.bans.includes(c.did)) { MOD.bans.push(c.did); MOD.banNames[c.did] = nm; MOD.banUntil[c.did] = Date.now() + min * 60e3; MOD.banTO[c.did] = 1; saveMod(); send(c, banMsg(c)); } else send(c, { t: 'kicked' });
    acLog(nm + (min ? ' was timed out for ' + min + ' minutes' : ' was kicked') + ' for cheating.'); c.close();
  },
});
setInterval(() => AC.clean(), 60e3).unref();
function acLog(msg) { LOG.unshift({ nm: 'Anti-cheat', msg, t: Date.now() }); if (LOG.length > 20) LOG.length = 20; for (const s of wss.clients) if (rankOf(s) > 0) send(s, { t: 'repnote', msg: '🛡️ ' + msg }); }
// one open report per player: more of the same only counts up
function acReport(c, tx) {
  if (!c.did) return;
  const r = (MOD.reports || []).find(q => q.ac && !q.done && q.tdid === c.did);
  if (r) { r.n = (r.n || 1) + 1; r.tx = '🛡️ ' + tx + ' · ' + r.n + ' times'; r.nm = nameOf(c); r.lobby = c.lobby; r.t = Date.now(); saveMod(); return; }
  repPush({ k: 'rep', ac: 1, by: 'Anti-cheat', nm: nameOf(c), tdid: c.did, trk: 0, lobby: c.lobby, tx: '🛡️ ' + tx, t: Date.now() });
  for (const s of wss.clients) if (rankOf(s) > 0) send(s, { t: 'repnote', msg: '🛡️ ' + nameOf(c) + ': ' + tx + '. Check the Reports panel.' });
}
// someone says they are an owner or mod but has no pass. Could be a cheater, or a real mod from before v128: the owner decides.
function acRole(c, ro) {
  send(c, { t: 'rolewait', what: ro });
  const tx = 'Says they are ' + (ro === 'owner' ? 'an Owner' : 'a Mod') + '. If true, tap Give ' + (ro === 'owner' ? 'Owner' : 'Mod');
  if (!(MOD.reports || []).some(q => q.ac && !q.done && q.tdid === c.did)) acReport(c, tx);
}
const ROLE_BIRDS = { skycrown: 'owner', mooncrown: 'owner', modhawk: 'mod' }, ROLE_COS = { crown: 'owner', moon: 'owner', modcap: 'mod' };
// what other players see: tags, birds and hats that only owners and mods have are taken off anyone who isn't one
function acShow(c, d) {
  const pr = provenRole(c), has = w => !w || pr === 'owner' || pr === w || rankOf(c) > 0 && w === 'mod';
  if (d.ro) { if (pr) d.ro = pr === 'owner' && d.ro !== 'Mod' ? 'Owner' : 'Mod'; else delete d.ro; }
  if (!has(ROLE_BIRDS[d.rb])) d.rb = null;
  if (Array.isArray(d.pb)) d.pb = d.pb.filter(b => Array.isArray(b) && has(ROLE_BIRDS[b[0]]));
  if (Array.isArray(d.gb) && !has(ROLE_BIRDS[d.gb[0]])) delete d.gb;
  if (Array.isArray(d.ce)) d.ce = d.ce.map(k => has(ROLE_COS[k]) ? k : '');
}
// Render's free plan wipes data/mod.json on restarts, which used to unban everyone. The main owner's game keeps a copy of the
// bans and removed roles, and hands it back when it connects after a wipe.
function banCopy() {
  const l = [], r = Object.entries(MOD.revoked).filter(e => e[1].length).slice(-30); let n = JSON.stringify(r).length;
  for (const d of MOD.bans.slice().reverse()) { if (banLeft(d) < 0) continue; const e = [d, MOD.banNames[d] || 'Player', MOD.banUntil[d] || 0, MOD.banTO[d] ? 1 : 0]; n += JSON.stringify(e).length + 1; if (n > 6000) break; l.push(e); }
  return { l, r };
}
let banSent = '';
function banSync() { const b = banCopy(), s = JSON.stringify(b); if (s === banSent) return; banSent = s; for (const c of wss.clients) if (c.admin && c.banHi) send(c, { t: 'bansave', b }); }
setInterval(banSync, 3000).unref();
function banHi(c, b) {
  const okId = d => typeof d === 'string' && /^[A-Za-z0-9]{1,32}$/.test(d);
  if (!MOD.banK && b && typeof b === 'object') {
    for (const e of Array.isArray(b.l) ? b.l.slice(0, 300) : []) {
      if (!Array.isArray(e) || !okId(e[0]) || MOD.bans.includes(e[0])) continue;
      const u = Number.isFinite(e[2]) ? e[2] : 0; if (u && u < Date.now()) continue;
      MOD.bans.push(e[0]); MOD.banNames[e[0]] = String(e[1]).replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 16) || 'Player'; MOD.banUntil[e[0]] = u; MOD.banTO[e[0]] = e[3] ? 1 : 0;
    }
    for (const e of Array.isArray(b.r) ? b.r.slice(0, 60) : []) if (Array.isArray(e) && okId(e[0]) && Array.isArray(e[1]) && !MOD.revoked[e[0]]) MOD.revoked[e[0]] = e[1].filter(w => w === 'mod' || w === 'owner');
    for (const o of wss.clients) if (o !== c && !o.admin && isBanned(o)) { send(o, banMsg(o)); o.close(); }
  }
  MOD.banK = 1; c.banHi = true; saveMod(); send(c, { t: 'bansave', b: banCopy() });
}
function deliverTo(did) { for (const c of wss.clients) if (c.did === did && c.readyState === 1) return c; return null; }
function saveMod() { try { fs.mkdirSync(path.dirname(DATA), { recursive: true }); fs.writeFileSync(DATA, JSON.stringify(MOD)); } catch {} }
// bans can last a while (until a time) or forever (0); timeouts are short bans
function banLeft(did) { if (!did || !MOD.bans.includes(did)) return -1; const u = (MOD.banUntil || {})[did] || 0; if (!u) return 0; if (u > Date.now()) return u; unbanDid(did); saveMod(); return -1; }
function unbanDid(d) { const i = MOD.bans.indexOf(d); if (i >= 0) MOD.bans.splice(i, 1); for (const k of ['banNames', 'banUntil', 'banTO']) if (MOD[k]) delete MOD[k][d]; }
const isBanned = c => banLeft(c.did) >= 0;
const banMsg = c => { const u = banLeft(c.did); return { t: 'banned', u, to: !!(MOD.banTO || {})[c.did] }; };
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.bin': 'application/octet-stream', '.apk': 'application/vnd.android.package-archive' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/version') { res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-cache' }); return res.end('peiro v' + GAME_VER); }
  if (p === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (p === '/' || p === '') p = '/index.html';
  if (p === '/privacy' || p === '/privacy/') p = '/privacy.html';
  if (p === '/terms' || p === '/terms/') p = '/terms.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': p.startsWith('/maps/') ? 'public, max-age=31536000, immutable' : 'no-cache' }); // the big map files are asked for with ?v=<game version>
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MSG });
const lobbies = new Map();
let XDROP = 0, XSTOP = 0;
const WORLD = { tod: null, wx: null, until: 0 };   // last owner-panel Christmas present drop (ms)   // lobby name -> Set of clients
let nextId = 1;

function send(c, m) { if (c.readyState === 1) c.send(JSON.stringify(m)); }
function members(name) { if (!lobbies.has(name)) lobbies.set(name, new Set()); return lobbies.get(name); }
function publicLobby() {
  for (let i = 1; ; i++) { const n = 'public-' + i; if (members(n).size < MAX) return n; }
}
function leave(c) {
  tradeDrop(c);
  btDrop(c);
  c.cvz = 0;
  if (!c.lobby) return;
  const set = lobbies.get(c.lobby);
  if (set) { set.delete(c); for (const o of set) send(o, { t: 'left', id: c.id }); if (!set.size) { lobbies.delete(c.lobby); if (typeof CVOPEN !== "undefined") CVOPEN.delete(c.lobby); } }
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
  send(c, { t: 'cvopen', on: CVOPEN.has(name) ? 1 : 0 });
  c.evIn = 0;   // the game says again where it is
  if (XDROP && Date.now() - XDROP < 3600000) send(c, { t: 'xdrop', at: XDROP });
  if (XSTOP && Date.now() - XSTOP < 3600000) send(c, { t: 'xstop', at: XSTOP });
  if (WORLD.until > Date.now()) send(c, { t: 'world', w: WORLD });
  if (GR.ph !== 'off') { send(c, grState()); if (GR.gifts.size) send(c, { t: 'grgift', list: [...GR.gifts.values()] }); }
  send(c, raceLb());
  send(c, tabPub(tabFix(name)));
  if (CHAT.length) send(c, { t: 'chatlog', list: CHAT.slice(-20) });
  send(c, { t: 'peers', lobby: name.startsWith('public-') ? 'public' : name, list: [...set].filter(o => !o.away).map(o => ({ id: o.id, d: o.state })) });
  set.add(c);
  if (c.state) for (const o of set) if (o !== c) send(o, { t: 'p', id: c.id, d: c.state });
}

wss.on('connection', (c, req) => {
  c.ip = String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();
  c.id = 'p' + (nextId++).toString(36);
  c.state = null; c.lobby = null; c.win = Date.now(); c.n = 0;
  send(c, { t: 'hello', id: c.id, ver: GAME_VER, now: Date.now() });
  c.on('message', (raw, isBin) => {
    const now = Date.now();
    if (isBin) {
      // voice chat: 40 ms of mic audio, passed on to everyone in the same lobby (v94: you hear others even with your own mic off)
      if (now - (c.vwin || 0) > 1000) { c.vwin = now; c.vn = 0; }
      if (++c.vn > 30 || !c.lobby || raw.length > 1200 || isBanned(c)) return;
      const idb = Buffer.from(c.id);
      // v52: an owner who turned on "talk to everyone" is heard in every lobby (first byte 0 marks it)
      if (c.gv && rankOf(c) >= 2) {
        const out = Buffer.concat([Buffer.from([0, idb.length]), idb, raw]);
        for (const o of wss.clients) if (o !== c && o.lobby && o.state && o.readyState === 1) o.send(out, { binary: true });
        return;
      }
      const out = Buffer.concat([Buffer.from([idb.length]), idb, raw]);
      for (const o of lobbies.get(c.lobby) || []) if (o !== c && o.state && o.readyState === 1) o.send(out, { binary: true });
      return;
    }
    if (now - c.win > 1000) { c.win = now; c.n = 0; }
    if (++c.n > MAX_RATE) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hi') {
      c.v = Number(m.v) || 0;
      c.did = String(m.did || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 32) || null;
      c.home = Number.isInteger(m.home) && m.home >= 0 && m.home < 6 ? m.home : 0;
      if (isBanned(c)) { send(c, banMsg(c)); return c.close(); }
      ogHi(c, m);
      pecHi(c, m.pr); passHi(c, m.rk);
      if (c.did && MOD.deliver[c.did]) { for (const d of MOD.deliver[c.did]) sendOrder(c, d); delete MOD.deliver[c.did]; saveMod(); }
      c.cc = ccCheck(c, m.cct); c.co = coCheck(c, m.cot); c.nc = ncCheck(c, m.nc);
      const r = c.did && MOD.revoked[c.did];
      if (r) for (const what of r) send(c, { t: 'revoke', what });
    }
    else if (m.t === 'join') {
      // only up-to-date games with a device id may play online, so bans and panel actions always apply
      if ((c.v || 0) < GAME_VER || !c.did) { send(c, { t: 'reload' }); return c.close(); }
      if (isBanned(c)) { send(c, banMsg(c)); return c.close(); }
      join(c, m.lobby);
    }
    else if (m.t && m.t[0] === 't' && TRADE_MSGS.has(m.t) && c.lobby) tradeMsg(c, m);
    else if (m.t === 'evhit' || m.t === 'evin') evMsg(c, m);
    else if (m.t === 'grhit' || m.t === 'grin' || m.t === 'grpick' || m.t === 'grret') grMsg(c, m);
    else if (m.t === 'rcreq' || m.t === 'rcfin') raceMsg(c, m);
    else if ((m.t === 'btreq' || m.t === 'btans' || m.t === 'btmove' || m.t === 'btquit') && c.lobby) btMsg(c, m);
    else if (m.t && m.t.startsWith('cv') && c.lobby) cvMsg(c, m);
    else if (m.t === 'rbh' && c.lobby) {  // v82: boss-map hits, shared with the lobby so everyone fights the same boss (k: 0-3 the big bosses, 4-19 the mini bosses)
      const k = m.k | 0, w = m.w | 0, f = +m.f;
      if (k < 0 || k > 19 || !(f >= 0 && f <= 1) || (f > 0 && c.rbT && now - c.rbT < 150)) return;
      if (!AC.kill(c, k, f)) return;
      c.rbT = now;
      for (const o of lobbies.get(c.lobby) || []) if (o !== c) send(o, { t: 'rbh', k, w, f });
    }
    else if (m.t === 'act' && rankOf(c) > 0) act(c, m);
    else if (m.t === 'gwhi' && c.admin) gwHi(c, m.gw);
    else if (m.t === 'banhi' && c.admin) banHi(c, m.b);
    else if (m.t === 'chat' && c.lobby) chatMsg(c, m);
    else if ((m.t === 'report' || m.t === 'bug' || m.t === 'madd') && c.lobby) reportMsg(c, m);
    else if (m.t === 'gvc') { const on = !!m.on && rankOf(c) >= 2; if (on !== !!c.gv) { c.gv = on; send(c, { t: 'gvc', on }); if (on) chatSys('📢 ' + nameOf(c) + ' is talking to the whole server.'); } }
    else if (m.t === 'staff') {
      // the game says this player has an owner or mod bird: open the owner/mod panel for them (unless that role was taken away)
      const ro = m.ro === 'Owner' ? 'owner' : m.ro === 'Mod' ? 'mod' : '';
      // v128: only with a signed pass (or the main owner's code). An owner's pass is fine for a mod, not the other way around.
      const pr = provenRole(c), gone = c.did && (MOD.revoked[c.did] || []).includes(ro);
      c.staff = ro && !gone && (pr === 'owner' || pr === ro) ? ro : null;
      if (ro && !gone && !c.staff && c.did && c.lobby) acRole(c, ro);
      sendRole(c);
    }
    else if (m.t === 'pecs' && c.lobby) { if (Number.isFinite(m.n) && m.n >= 0) AC.pecs(c, m.n); if (c.state) pecCheck(c, m); else c.pecWait = m; }   // no name yet: wait for their first update
    else if (m.t === 'order' && c.did) { addOrder(c, m.o); }
    else if (m.t === 'orders' && c.did && Array.isArray(m.list)) { for (const o of m.list.slice(0, 20)) { addOrder(c, o); const k = String(o && o.c || '').toUpperCase(); if (MOD.orders[k] && MOD.orders[k].did === c.did && c.state && c.state.nm) MOD.orders[k].nm = nameOf(c); } }
    else if (m.t === 'revoked' && c.pendingRevoke) {
      const p = c.pendingRevoke; c.pendingRevoke = null; clearTimeout(p.timer);
      send(p.admin, { t: 'actok', msg: nameOf(c) + (m.what === 'mod' ? ' is not a mod anymore.' : ' is not an owner anymore.') });
    }
    else if (m.t === 'admin') {
      if ((c.admin && !m.typed) || (c.badAdmin || 0) >= 5) return;
      const key = String(m.key || '').toUpperCase().slice(0, 40);
      const ok = adminKeyOk(key);
      if (!ok) c.badAdmin = (c.badAdmin || 0) + 1; else c.admin = true;
      if (m.typed) send(c, { t: 'adminkey', ok: ok ? 1 : 0 });
      sendRole(c);
    }
    else if (m.t === 'p' && c.lobby && m.d && typeof m.d === 'object' && !Array.isArray(m.d)) {
      const show = AC.move(c, m.d); if (c.readyState !== 1) return;   // kicked just now
      if (!show) { c.lastP = now; return; }
      AC.ride(c, m.d); acShow(c, m.d);
      if (c.cc) m.d.cc = 1; else delete m.d.cc;  // only the server says who is a Content Creator
      if (c.co) m.d.co = 1; else delete m.d.co;  // v69: ...and who is a Co-Owner
      if (c.nc) m.d.nc = c.nc; else delete m.d.nc;  // ...and who has an owner-given name colour
      c.state = m.d; c.lastP = now; c.away = false; if (c.pecWait) { pecCheck(c, c.pecWait); c.pecWait = null; }   // a player who was hidden as gone shows up again for everyone
      for (const o of lobbies.get(c.lobby) || []) if (o !== c) send(o, { t: 'p', id: c.id, d: m.d });
    }
  });
  c.on('close', () => leave(c));
  c.isAlive = true; c.on('pong', () => { c.isAlive = true; });
});

// ---------- v52: server-wide text chat (every lobby sees it). Owners start a message with ! to show it as a big banner ----------
const CHAT = [];
const CHAT_BAD = /\b(fuck\w*|shit\w*|bitch\w*|cunt\w*|nigg\w*|fag\w*|retard\w*|whore\w*|slut\w*|dick|pussy|asshole\w*|porn\w*|rape\w*|kys)\b/gi;
function chatPush(o) { o.ts = Date.now(); CHAT.push(o); if (CHAT.length > 40) CHAT.shift(); sendAll(o); }
function chatSys(tx) { chatPush({ t: 'chat', sys: 1, tx: String(tx).slice(0, 140) }); }
function chatMsg(c, m) {
  if (isBanned(c)) return;
  const now = Date.now();
  if (now - (c.cwin || 0) > 10000) { c.cwin = now; c.cn = 0; }
  if (++c.cn > 5 || now - (c.clast || 0) < 900) return send(c, { t: 'chatno', why: 'Slow down! Wait a few seconds before chatting again.' });
  c.clast = now;
  let tx = String(m.tx || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const rk = rankOf(c), big = rk >= 2 && tx[0] === '!';
  if (big) tx = tx.slice(1).trim();
  if (!tx) return;
  tx = tx.replace(CHAT_BAD, w => '*'.repeat(w.length));
  const lob = c.lobby && c.lobby.startsWith('public-') ? '' : String(c.lobby || '').replace(/^peiro-/, '').toUpperCase();
  chatPush({ t: 'chat', id: c.id, nm: nameOf(c), ro: c.admin || c.staff === 'owner' ? 'Owner' : c.co ? 'Co-Owner' : rk === 1 ? 'Mod' : '', cc: c.cc ? 1 : undefined, lob, tx, big: big ? 1 : undefined });
}

// ---------- bird trading: up to 5 birds + Pecs each side; both accept, both confirm, then both games check and swap ----------
// ---------- v51 bird battles: the server runs player vs player battles turn by turn ----------
// ---- bird battle rules (same code in public/index.html and server.js) ----
const BT_SC=4,BT_MAXT=25,BT_RM={common:1,uncommon:1.07,rare:1.14,epic:1.22,legendary:1.3,pet:1.24,golden:1.34,og:1.34,owner:1.4,mod:1.4};
function btStats(r,L,e){const R=BT_RM[r]||1;L=Math.max(1,Math.min(25,L|0||1));e=Math.max(0,Math.min(2,e|0));
 return {mhp:Math.round(120*R*(1+.06*(L-1))*(1+.12*e)),hp:0,atk:14*R*(1+.05*(L-1))*(1+.12*e),spd:10*R*(1+.015*(L-1))*(1+.05*e),L,e,sup:L>=10,sc:0,cd:0,g:false};}
// one turn: both fighters pick a move (peck, spec, guard, super). Changes A and B, returns what happened in order.
function btTurn(A,B,ma,mb,rnd){const F=[A,B],M=[ma,mb],ev=[];
 for(let i=0;i<2;i++){let m=M[i];const f=F[i];if(!['peck','spec','guard','super'].includes(m))m='peck';if(m==='spec'&&f.cd>0)m='peck';if(m==='super'&&!(f.sup&&f.sc>=BT_SC))m='peck';M[i]=m;f.g=m==='guard';}
 for(let i=0;i<2;i++)if(M[i]==='guard'){const f=F[i],h=Math.min(f.mhp-f.hp,Math.round(f.mhp*.06));f.hp+=h;f.sc=Math.min(BT_SC,f.sc+1);ev.push({s:i,m:'guard',h,hp:f.hp});}
 const ord=F[0].spd===F[1].spd?(rnd()<.5?[0,1]:[1,0]):(F[0].spd>F[1].spd?[0,1]:[1,0]);
 for(const i of ord){const m=M[i];if(m==='guard')continue;const a=F[i],d=F[1-i];if(a.hp<=0||d.hp<=0)continue;
  const e={s:i,m,d:0};let mul=m==='super'?3.2:m==='spec'?1.7:1;
  if(m==='spec'&&rnd()<.15)e.miss=1;
  else{if(rnd()<.08){mul*=1.5;e.crit=1;}let dmg=a.atk*mul*(.85+rnd()*.3);if(d.g)dmg*=m==='super'?.6:.35;dmg=Math.max(1,Math.round(dmg));
   if(m!=='super'){const ch=a.L>=15?.5:a.L>=5?.25:0;if(rnd()<ch){const x=Math.max(1,Math.round(dmg*.4));e.echo=x;dmg+=x;}}
   d.hp=Math.max(0,d.hp-dmg);e.d=dmg;if(m!=='peck')d.sc=Math.min(BT_SC,d.sc+1);if(d.hp<=0)e.ko=1;}
  if(m==='spec')a.cd=2;if(m==='super')a.sc=0;e.hp=d.hp;ev.push(e);}
 for(const f of F){f.sc=Math.min(BT_SC,f.sc+1);if(f.cd>0)f.cd--;f.g=false;}
 return {ev,M};}
// who won: -1 = nobody yet. After BT_MAXT turns the bird with more health left (as a share) wins.
function btWinner(A,B,turn){if(A.hp<=0&&B.hp<=0)return 0;if(B.hp<=0)return 0;if(A.hp<=0)return 1;if(turn>=BT_MAXT)return A.hp/A.mhp>=B.hp/B.mhp?0:1;return -1;}

const BT_RAR = { pigeon: 'common', sparrow: 'common', crow: 'common', duck: 'common', mockingbird: 'uncommon', bluejay: 'uncommon', parrot: 'uncommon', owl: 'rare', penguin: 'rare', flamingo: 'rare',
  toucan: 'epic', peacock: 'epic', pterodactyl: 'legendary', phoenix: 'legendary', goldking: 'golden', ograven: 'og',
  blossomfinch: 'pet', thunderhawk: 'pet', frostwren: 'pet', lavaparrot: 'pet', jadecrane: 'pet', starnight: 'pet', cottonpuff: 'pet', royalswan: 'pet', rainbowlory: 'pet', skycrown: 'owner', mooncrown: 'owner', modhawk: 'mod' };
const BT_TURN_MS = 25000;
function btClean(b, c) {
  if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !Object.hasOwn(BT_RAR, b.id)) return null;
  if (ROLE_BIRDS[b.id] && !provenRole(c)) return null;   // v128: owner and mod birds only fight for owners and mods
  const n = (x, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(+x) ? Math.floor(+x) : lo));
  return { id: b.id, v: n(b.v, 0, 17), e: n(b.e, 0, 2), l: n(b.l, 1, 25) };
}
function btPub(f) { return { mhp: f.mhp, hp: f.hp, atk: f.atk, spd: f.spd, L: f.L, e: f.e, sup: f.sup, sc: f.sc, cd: f.cd }; }
function btFinish(bt, win, why) {
  if (bt.done) return; bt.done = true; if (bt.timer) clearTimeout(bt.timer);
  for (const c of bt.c) { if (c.battle === bt) c.battle = null; send(c, { t: 'btend', win, why: why || '' }); }
}
function btArm(bt) {
  if (bt.timer) clearTimeout(bt.timer);
  bt.timer = setTimeout(() => { bt.timer = null; if (bt.done) return; for (let i = 0; i < 2; i++) if (!bt.M[i]) bt.M[i] = 'peck'; btResolve(bt); }, BT_TURN_MS);
}
function btResolve(bt) {
  const r = btTurn(bt.F[0], bt.F[1], bt.M[0], bt.M[1], Math.random); bt.turn++; bt.M = [null, null];
  const win = btWinner(bt.F[0], bt.F[1], bt.turn);
  const st = bt.F.map(f => ({ hp: f.hp, sc: f.sc, cd: f.cd }));
  for (const c of bt.c) send(c, { t: 'btturn', turn: bt.turn, ev: r.ev, M: r.M, st, win });
  if (win >= 0) { bt.done = true; clearTimeout(bt.timer); for (const c of bt.c) if (c.battle === bt) c.battle = null; } else btArm(bt);
}
function btDrop(c) {
  if (c.battle && !c.battle.done) { const bt = c.battle, me = bt.c.indexOf(c); btFinish(bt, 1 - me, nameOf(c) + ' left the battle.'); }
  for (const o of wss.clients) if (o.btreqs && o.btreqs.delete(c.id)) send(o, { t: 'btreqgone', from: c.id });
  c.btreqs = null; c.battle = null;
}
function btMsg(c, m) {
  if (m.t === 'btreq') {
    const o = findClient(String(m.to || '')), b = btClean(m.b, c);
    if (!b) return;
    if (!o || o === c || o.lobby !== c.lobby) return send(c, { t: 'btmsg', msg: 'That player is not in your server.' });
    if (c.battle) return;
    if (o.battle) return send(c, { t: 'btmsg', msg: nameOf(o) + ' is in a battle. Try again soon.' });
    c.btOffer = b; o.btreqs = o.btreqs || new Set(); o.btreqs.add(c.id);
    return send(o, { t: 'btreq', from: c.id, nm: nameOf(c), b: 'Lv ' + b.l + ' ' + b.id });
  }
  if (m.t === 'btans') {
    const o = findClient(String(m.from || ''));
    if (c.btreqs) c.btreqs.delete(String(m.from || ''));
    if (!o) return send(c, { t: 'btmsg', msg: 'That player left.' });
    if (!m.ok) return send(o, { t: 'btmsg', msg: nameOf(c) + ' said no to a battle.' });
    const b = btClean(m.b, c), a = o.btOffer;
    if (!b || !a) return send(c, { t: 'btmsg', msg: 'That challenge ran out. Ask them again.' });
    if (o.lobby !== c.lobby) return send(c, { t: 'btmsg', msg: 'That player is not in your server.' });
    if (c.battle || o.battle) return send(c, { t: 'btmsg', msg: 'Someone is already in a battle.' });
    o.btOffer = null;
    const F = [a, b].map(x => { const f = btStats(BT_RAR[x.id], x.l, x.e); f.hp = f.mhp; return f; });
    const bt = { c: [o, c], F, M: [null, null], turn: 0, timer: null, done: false };
    o.battle = c.battle = bt;
    const nm = [nameOf(o), nameOf(c)], f = [a, b], st = F.map(btPub);
    bt.c.forEach((cl, side) => send(cl, { t: 'btstart', side, f, nm, st }));
    return btArm(bt);
  }
  const bt = c.battle; if (!bt || bt.done) return;
  const me = bt.c.indexOf(c);
  if (m.t === 'btquit') return btFinish(bt, 1 - me, nameOf(c) + ' gave up.');
  if (m.t === 'btmove') {
    if (bt.M[me]) return;
    bt.M[me] = ['peck', 'spec', 'guard', 'super'].includes(m.m) ? m.m : 'peck';
    if (bt.M[0] && bt.M[1]) btResolve(bt);
  }
}

const TRADE_MSGS = new Set(['treq', 'tans', 'toffer', 'tacc', 'tconf', 'tready', 'tcancel', 'tseat']);
// v60: the trading table in each lobby has two ends. Standing at an end takes it; when both ends are taken, a trade starts by itself.
const TABLES = new Map();   // lobby -> { '-1': client|null, '1': client|null }
function tabOf(lobby) { if (!TABLES.has(lobby)) TABLES.set(lobby, { '-1': null, '1': null }); return TABLES.get(lobby); }
function lobbySend(lobby, m) { const s = JSON.stringify(m); for (const o of lobbies.get(lobby) || []) if (o.readyState === 1) o.send(s); }
function tabPub(T) { const f = c => c ? [c.id, nameOf(c)] : 0; return { t: 'tseats', s: { '-1': f(T['-1']), '1': f(T['1']) } }; }
function tabSync(lobby) { if (lobby) lobbySend(lobby, tabPub(tabOf(lobby))); }
function tabFix(lobby) { const T = tabOf(lobby); for (const k of ['-1', '1']) { const c = T[k]; if (c && (c.readyState !== 1 || c.lobby !== lobby || c.tsd !== +k)) T[k] = null; } return T; }
function tabTry(lobby) {
  const T = tabFix(lobby), a = T['-1'], b = T['1'];
  if (!a || !b || a.trade || b.trade) return;
  const tr = { a, b, table: lobby, stage: 'offer', off: new Map([[a, emptyOffer()], [b, emptyOffer()]]), acc: new Set(), conf: new Set(), ready: new Map(), timer: null };
  a.trade = b.trade = tr; tradeSync(tr);
}
function tabLeave(c, quiet) {
  if (!c.tsd || !c.tlobby) { c.tsd = 0; return; }
  const lobby = c.tlobby, T = tabOf(lobby); if (T[String(c.tsd)] === c) T[String(c.tsd)] = null; c.tsd = 0; c.tlobby = null;
  if (c.trade && c.trade.table) tradeEnd(c.trade, nameOf(c) + ' walked away from the table.');
  if (!quiet) tabSync(lobby);
}
function tabSeat(c, sd) {
  sd = sd === 1 || sd === -1 ? sd : 0;
  if (sd === (c.tsd || 0) && c.tlobby === c.lobby) return;
  if (c.tsd) tabLeave(c, true);
  if (sd) { const T = tabFix(c.lobby), cur = T[String(sd)];
    if (cur && cur !== c) send(c, { t: 'tmsg', msg: nameOf(cur) + ' is already standing there.' });
    else { T[String(sd)] = c; c.tsd = sd; c.tlobby = c.lobby; } }
  tabSync(c.lobby); tabTry(c.lobby);
}
const emptyOffer = () => ({ birds: [] });   // v131: birds only, Pecs can't be traded (anything a game sends about Pecs is ignored)
const NO_TRADE = new Set(['skycrown', 'mooncrown', 'modhawk', 'ograven']);  // owner, mod and OG birds can never be traded
function cleanOffer(m) {
  if (!Array.isArray(m.birds) || m.birds.length > 5) return null;
  const birds = [];
  for (const b of m.birds) {
    if (!Array.isArray(b) || typeof b[0] !== 'string' || !/^[a-z]{1,16}$/.test(b[0]) || !Number.isInteger(b[1]) || b[1] < 0 || b[1] > 17) return null;
    if (NO_TRADE.has(b[0])) return null;
    birds.push([b[0], b[1]]);
  }
  return { birds };
}
function tradeSync(tr) {
  for (const [me, th] of [[tr.a, tr.b], [tr.b, tr.a]]) send(me, { t: 'tstate', stage: tr.stage,
    me: { ...tr.off.get(me), acc: tr.acc.has(me), conf: tr.conf.has(me) },
    them: { nm: nameOf(th), ...tr.off.get(th), acc: tr.acc.has(th), conf: tr.conf.has(th) } });
  // everyone in the lobby sees what is on the table
  if (tr.table) { const s = {}; for (const c of [tr.a, tr.b]) s[String(c.tsd)] = { ...tr.off.get(c), acc: tr.acc.has(c), conf: tr.conf.has(c) };
    lobbySend(tr.table, { t: 'ttab', stage: tr.stage, s }); }
}
function tabAfter(tr) { if (!tr.table) return; lobbySend(tr.table, { t: 'ttab', s: null }); const l = tr.table; setTimeout(() => tabTry(l), 2500); }
function tradeEnd(tr, why) {
  if (tr.timer) clearTimeout(tr.timer);
  for (const c of [tr.a, tr.b]) { if (c.trade === tr) c.trade = null; send(c, { t: 'tend', why }); }
  tabAfter(tr);
}
function tradeDrop(c) {
  tabLeave(c);
  if (c.trade) tradeEnd(c.trade, nameOf(c) + ' left, so the trade was cancelled.');
  for (const o of wss.clients) if (o.treqs && o.treqs.delete(c.id)) send(o, { t: 'treqgone', from: c.id });
  c.treqs = null;
}
function tradeMsg(c, m) {
  const tr = c.trade;
  if (m.t === 'tseat') return tabSeat(c, m.sd);
  if (m.t === 'treq') {
    const o = findClient(String(m.to || ''));
    if (!o || o === c || o.lobby !== c.lobby) return send(c, { t: 'tmsg', msg: 'That player is not in your server.' });
    if (c.trade) return;
    if (o.trade) return send(c, { t: 'tmsg', msg: nameOf(o) + ' is already trading. Try again soon.' });
    o.treqs = o.treqs || new Set(); o.treqs.add(c.id);
    return send(o, { t: 'treq', from: c.id, nm: nameOf(c) });
  }
  if (m.t === 'tans') {
    const o = findClient(String(m.from || ''));
    if (c.treqs) c.treqs.delete(String(m.from || ''));
    if (!o) return send(c, { t: 'tmsg', msg: 'That player left.' });
    if (!m.ok) return send(o, { t: 'tmsg', msg: nameOf(c) + ' said no to trading.' });
    if (o.lobby !== c.lobby) return send(c, { t: 'tmsg', msg: 'That player is not in your server.' });
    if (c.trade || o.trade) return send(c, { t: 'tmsg', msg: 'Someone is already trading.' });
    const t2 = { a: o, b: c, stage: 'offer', off: new Map([[o, emptyOffer()], [c, emptyOffer()]]), acc: new Set(), conf: new Set(), ready: new Map(), timer: null };
    o.trade = c.trade = t2;
    return tradeSync(t2);
  }
  if (!tr) return;
  const other = tr.a === c ? tr.b : tr.a;
  if (m.t === 'tcancel') return tradeEnd(tr, nameOf(c) + ' cancelled the trade.');
  if (tr.stage === 'swap') {
    if (m.t !== 'tready' || tr.ready.has(c)) return;
    tr.ready.set(c, !!m.ok);
    if (tr.ready.size < 2) return;
    clearTimeout(tr.timer); tr.timer = null;
    if (![...tr.ready.values()].every(Boolean)) return tradeEnd(tr, 'Trade cancelled: someone no longer had everything they offered.');
    const A = tr.off.get(tr.a), B = tr.off.get(tr.b);
    tr.a.trade = tr.b.trade = null;
    send(tr.a, { t: 'tdone', give: A, get: B });
    send(tr.b, { t: 'tdone', give: B, get: A });
    tabAfter(tr);
    return;
  }
  if (m.t === 'toffer') {
    const o = cleanOffer(m); if (!o) return;
    tr.off.set(c, o); tr.acc.clear(); tr.conf.clear(); tr.stage = 'offer';
    return tradeSync(tr);
  }
  if (m.t === 'tacc' && tr.stage === 'offer') {
    const A = tr.off.get(tr.a), B = tr.off.get(tr.b);
    if (!A.birds.length && !B.birds.length) return send(c, { t: 'tmsg', msg: 'Put a bird in the trade first.' });
    tr.acc.add(c);
    if (tr.acc.size === 2) tr.stage = 'confirm';
    return tradeSync(tr);
  }
  if (m.t === 'tconf' && tr.stage === 'confirm') {
    tr.conf.add(c);
    if (tr.conf.size < 2) return tradeSync(tr);
    tr.stage = 'swap'; tr.ready.clear();
    send(tr.a, { t: 'tprep', give: tr.off.get(tr.a) });
    send(tr.b, { t: 'tprep', give: tr.off.get(tr.b) });
    tr.timer = setTimeout(() => tradeEnd(tr, 'Trade cancelled: no answer from the other player.'), 8000);
  }
}

// ---------- v60: player reports, bug reports (Rules & Bug boards at the market) and "add me on Meta" ----------
const REP_WHY = { toxic: 'Being toxic / mean', cheat: 'Cheating', scam: 'Scamming in a trade', name: 'Bad name', voice: 'Bad words in voice', other: 'Something else' };
function repPush(o) { if (!Array.isArray(MOD.reports)) MOD.reports = []; o.id = MOD.repN = (MOD.repN || 0) + 1; MOD.reports.push(o); if (MOD.reports.length > 150) MOD.reports.splice(0, MOD.reports.length - 150); saveMod();
  LOG.unshift({ nm: o.by, msg: o.k === 'bug' ? '🐞 ' + o.tx : '🚩 reported ' + o.nm + ': ' + o.tx, t: o.t }); if (LOG.length > 20) LOG.length = 20; }
function reportMsg(c, m) {
  const now = Date.now();
  if (m.t === 'bug') {
    if (now - (c.bugT || 0) < 20000) return send(c, { t: 'repok', k: 'bug', ok: 0, msg: 'Wait a little before sending another report.' });
    const tx = String(m.tx || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (tx.length < 3) return send(c, { t: 'repok', k: 'bug', ok: 0, msg: 'Write a little more about the bug.' });
    c.bugT = now; repPush({ k: 'bug', by: nameOf(c), did: c.did, lobby: c.lobby, tx: tx.replace(CHAT_BAD, '***'), t: now });
    // v61: owners and mods who are online see it pop up right away (and it lands on their Reports panel)
    for (const s of wss.clients) if (rankOf(s) > 0 && s !== c) send(s, { t: 'repnote', msg: '🐞 New bug report from ' + nameOf(c) + ': ' + tx.slice(0, 60) });
    return send(c, { t: 'repok', k: 'bug', ok: 1, msg: 'Thanks! Your bug report was sent to the owner.' });
  }
  const o = findClient(String(m.to || ''));
  if (!o || o === c || o.lobby !== c.lobby) return send(c, { t: 'repok', k: m.t, ok: 0, msg: 'That player is not in your lobby anymore.' });
  if (m.t === 'report') {
    c.repd = c.repd || {};
    if (now - (c.repT || 0) < 8000 || now - (c.repd[o.id] || 0) < 300000) return send(c, { t: 'repok', k: 'report', ok: 0, msg: 'You already reported them. Thanks!' });
    c.repT = now; c.repd[o.id] = now;
    const why = REP_WHY[m.why] || REP_WHY.other;
    repPush({ k: 'rep', by: nameOf(c), did: c.did, nm: nameOf(o), tdid: o.did, trk: tgtRank(o), lobby: c.lobby, tx: why, t: now });
    // let the owners and mods who are online know right away
    for (const s of wss.clients) if (rankOf(s) > 0 && s !== o) send(s, { t: 'repnote', msg: '🚩 ' + nameOf(c) + ' reported ' + nameOf(o) + ' (' + why + ') in ' + (c.lobby || '') });
    return send(c, { t: 'repok', k: 'report', ok: 1, msg: 'Thanks. ' + nameOf(o) + ' was reported to the owner and mods.' });
  }
  if (m.t === 'madd') {
    if (now - (c.maddT || 0) < 4000) return;
    c.maddT = now;
    const mine = typeof m.mn === 'string' ? m.mn.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 30) : '';
    send(o, { t: 'mreq', from: c.id, nm: nameOf(c), mn: mine });
    return send(c, { t: 'repok', k: 'madd', ok: 1, msg: '' });
  }
}

// ---------- v134: the Tempest King lives in his own secret map (Lantern Balloons). Every lobby has its own fight ----------
// The game sends evin (0 = not in his map, 1 = in the map, 2 = on his tower) and evhit (damage). He wakes up when somebody steps onto his tower, goes back to
// sleep when everyone is gone for 20 seconds or after 10 minutes, and is gone for 5 minutes after a win. His crown and birds can be won once every 90 minutes
// per player (the same pace as when he came every 90 minutes).
const EV_FIGHT = 10 * 60e3, EV_REST = 5 * 60e3, EV_AWAY = 20e3, EV_PRIZE = 90 * 60e3;
const EV_BIRDS = ['toucan', 'peacock', 'pterodactyl', 'phoenix'], EV_COLORS = [4, 13, 14, 15, 16, 17];
const EVLOB = new Map(), EVPAID = new Map();   // lobby -> its fight, device id -> when they last got a roll for a prize
const evHpFor = n => Math.min(450000, 120000 + 60000 * Math.max(0, n - 1));
function evGet(lobby) {
  let E = EVLOB.get(lobby);
  if (!E) EVLOB.set(lobby, E = { ph: 'sleep', id: 0, hp: 1, max: 1, end: 0, dmg: new Map(), nextAtk: 0, last: -1, away: 0, sync: 0 });
  return E;
}
const evState = E => ({ t: 'ev', ph: E.ph, id: E.id, hp: Math.max(0, Math.round(E.hp)), max: E.max, end: E.end, low: E.hp < E.max * 0.25 });
function sendAll(m) { const s = JSON.stringify(m); for (const c of wss.clients) if (c.lobby && c.readyState === 1) c.send(s); }
const evPeople = (lobby, z = 1) => [...(lobbies.get(lobby) || [])].filter(c => (c.evIn | 0) >= z && c.readyState === 1);
function evTell(lobby, m) { const s = JSON.stringify(m); for (const c of evPeople(lobby)) c.send(s); }
function evEnd(lobby, E, won, stopped) {
  const now = Date.now(), top = [...E.dmg.values()].sort((a, b) => b.d - a.d).slice(0, 5).map(p => ({ nm: p.nm, d: Math.round(p.d) }));
  E.ph = won ? 'dead' : 'sleep'; E.end = won ? now + EV_REST : 0; E.hp = E.max; E.away = 0;
  if (!won) { evTell(lobby, { t: 'evlose', id: E.id, top, stopped: stopped ? 1 : undefined }); evTell(lobby, evState(E)); return; }
  const ranked = [...E.dmg.entries()].sort((a, b) => b[1].d - a[1].d).map(e => e[0]);
  for (const [k, at] of EVPAID) if (now - at > EV_PRIZE) EVPAID.delete(k);
  const paid = new Set();
  for (const c of lobbies.get(lobby) || []) {
    const i = c.did ? ranked.indexOf(c.did) : -1; let me = null;
    if (i >= 0 && !paid.has(c.did)) {
      paid.add(c.did);
      const wait = EVPAID.has(c.did) ? EVPAID.get(c.did) + EV_PRIZE - now : 0;
      if (wait <= 0) EVPAID.set(c.did, now);
      me = { rank: i + 1, d: Math.round(E.dmg.get(c.did).d), wait: Math.max(0, wait), cos: wait <= 0 && (i === 0 || Math.random() < 0.2),
        bird: wait <= 0 && Math.random() < 0.1 ? { id: EV_BIRDS[Math.floor(Math.random() * EV_BIRDS.length)], v: EV_COLORS[Math.floor(Math.random() * EV_COLORS.length)] } : null };
    }
    if (me || c.evIn) send(c, { t: 'evwin', id: E.id, top, me });
  }
  evTell(lobby, evState(E));
}
function evMsg(c, m) {
  if (!c.lobby) return;
  const E = evGet(c.lobby), now = Date.now();
  if (m.t === 'evin') { const was = c.evIn | 0; c.evIn = Math.max(0, Math.min(2, m.on | 0)); if (c.evIn && !was) send(c, evState(E)); return; }
  if (E.ph !== 'fight' || m.id !== E.id || !c.did || !c.evIn) return;
  let n = Number(m.n); if (!Number.isFinite(n) || n <= 0) return;
  if (!AC.hit(c, n, 4000)) return;
  // cap damage per player: at most 4000 a second
  if (!c.evW || now - c.evW > 1000) { c.evW = now; c.evD = 0; }
  n = Math.min(n, 4000 - c.evD); if (n <= 0) return; c.evD += n;
  const p = E.dmg.get(c.did) || { nm: nameOf(c), d: 0 }; p.nm = nameOf(c); p.d += n; E.dmg.set(c.did, p);
  E.hp -= n; if (E.hp <= 0) evEnd(c.lobby, E, true);
}
setInterval(() => {
  const now = Date.now();
  for (const [lobby, E] of EVLOB) {
    if (!lobbies.has(lobby)) { EVLOB.delete(lobby); continue; }
    if (E.ph === 'dead' && now >= E.end) { E.ph = 'sleep'; evTell(lobby, evState(E)); }
    const ft = evPeople(lobby, 2);
    if (E.ph === 'sleep') {
      if (!ft.length) continue;
      E.ph = 'fight'; E.id = now; E.max = E.hp = evHpFor(ft.length); E.end = now + EV_FIGHT; E.dmg = new Map(); E.nextAtk = now + 5000; E.last = -1; E.away = 0; E.sync = now;
      evTell(lobby, evState(E)); continue;
    }
    if (E.ph !== 'fight') continue;
    if (now >= E.end) { evEnd(lobby, E, false); continue; }
    if (!ft.length) { if (!E.away) E.away = now; if (now - E.away > EV_AWAY) evEnd(lobby, E, false); continue; }
    E.away = 0;
    const want = evHpFor(ft.length); if (want > E.max) { E.hp += want - E.max; E.max = want; }   // more fighters: he gets tougher (only goes up)
    if (now - E.sync >= 500) { E.sync = now; evTell(lobby, evState(E)); }
    if (now >= E.nextAtk) {
      // an attack takes 1.6 to 2.1 s to land and 1.6 s to finish, so they never cut each other off
      E.nextAtk = now + (E.hp < E.max * 0.25 ? 3000 : 3900);
      let k = Math.floor(Math.random() * 5); if (k === E.last) k = (k + 1 + Math.floor(Math.random() * 4)) % 5; E.last = k;
      evTell(lobby, { t: 'evatk', k, tg: ft[Math.floor(Math.random() * ft.length)].id, s: Math.floor(Math.random() * 1e9) });
    }
  }
}, 250);

// ---------- Christmas (Dec 1 - Jan 6): Grumpus invades the North Pole every 30 minutes (2 min warning, then up to 8 min fight) ----------
const XMAS_ON = () => { const d = new Date(), m = d.getUTCMonth(), day = d.getUTCDate(); return (m === 11 && Date.now() < Date.UTC(d.getUTCFullYear(), 11, 26, 6)) || (m === 10 && day === 30); };   // v75: the North Pole event ends Dec 26 (Forgotten Caverns open)
const GR_EVERY = 30 * 60e3, GR_WARN = 2 * 60e3, GR_FIGHT = 8 * 60e3, GR_GOAL = 12, GR_STUN = 8000;
const GR = { ph: 'off', id: 0, win: -1, hp: 1, max: 1, tot: [0, 0, 0, 0], tmax: 1, ret: 0, stun: 0, start: 0, end: 0, dmg: new Map(), nextAtk: 0, lastK: -1, gifts: new Map(), gn: 0, nextGift: 0, half: false };
const grState = () => ({ t: 'gr', ph: GR.ph, id: GR.id, hp: Math.max(0, Math.round(GR.hp)), max: GR.max, tot: GR.tot.map(h => Math.max(0, Math.round(h))), tmax: GR.tmax, ret: GR.ret, goal: GR_GOAL, end: GR.end, start: GR.start, stun: GR.stun, low: GR.hp < GR.max * 0.25 });
const grFighters = () => [...wss.clients].filter(c => c.grIn && c.lobby && c.readyState === 1);
const grHpFor = n => Math.min(600000, 60000 + 45000 * Math.max(0, n - 1));
const grTotFor = n => 6000 + 2500 * Math.max(0, n - 1);
function grWarn(id, start) { GR.ph = 'warn'; GR.id = id; GR.start = start; GR.end = start + GR_FIGHT; GR.dmg = new Map(); GR.ret = 0; GR.stun = 0; GR.gifts.clear(); for (const c of wss.clients) c.grCarry = null; sendAll(grState()); }
function grFight() {
  const n = Math.max(1, grFighters().length);
  GR.ph = 'fight'; GR.max = grHpFor(n); GR.hp = GR.max; GR.tmax = grTotFor(n); GR.tot = [GR.tmax, GR.tmax, GR.tmax, GR.tmax]; GR.half = false; GR.stun = 0;
  GR.nextAtk = Date.now() + 6000; GR.nextGift = Date.now() + 2000; sendAll(grState());
}
const grScore = p => p.d + p.r * 1000;
function grTop() { return [...GR.dmg.values()].sort((a, b) => grScore(b) - grScore(a)).slice(0, 5).map(p => ({ nm: p.nm, d: Math.round(p.d), r: p.r })); }
function grFinish(won, stopped) {
  GR.ph = 'off'; GR.gifts.clear(); const top = grTop();
  const ranked = [...GR.dmg.entries()].sort((a, b) => grScore(b[1]) - grScore(a[1])).map(e => e[0]);
  for (const c of wss.clients) {
    if (!c.lobby) continue; c.grCarry = null;
    const i = !stopped && c.did ? ranked.indexOf(c.did) : -1; let me = null;
    if (i >= 0) {
      const p = GR.dmg.get(c.did);
      if (!p.paid && (p.d > 0 || p.r > 0)) {
        p.paid = true;
        me = won ? { rank: i + 1, d: Math.round(p.d), ret: p.r, coins: 150 + Math.min(350, Math.round(p.d / 100)) + p.r * 20 + (i === 0 ? 100 : 0), hat: i === 0 || Math.random() < 0.35 }
                 : { rank: i + 1, d: Math.round(p.d), ret: p.r, coins: 40 + p.r * 10, hat: false };
      }
    }
    send(c, { t: won ? 'grwin' : 'grlose', id: GR.id, top, me, stopped: stopped ? 1 : undefined });
  }
  sendAll(grState());
}
function grGiftSpawn() {
  const i = ++GR.gn, q = Math.random() * Math.PI * 2, d = 4 + Math.random() * 9;
  const g = { i, x: Math.round((46 + Math.cos(q) * d) * 10) / 10, z: Math.round((-46 + Math.sin(q) * d) * 10) / 10 };
  GR.gifts.set(i, g); sendAll({ t: 'grgift', list: [g] });
}
function grMsg(c, m) {
  if (m.t === 'grin') { c.grIn = !!m.on; return; }
  if (GR.ph !== 'fight' || m.id !== GR.id || !c.did) return;
  const now = Date.now(), p = GR.dmg.get(c.did) || { nm: nameOf(c), d: 0, r: 0 }; p.nm = nameOf(c); GR.dmg.set(c.did, p);
  if (m.t === 'grhit') {
    let n = Number(m.n); if (!Number.isFinite(n) || n <= 0) return;
    if (!AC.hit(c, n, 4000)) return;
    // at most 4000 damage a second per player
    if (!c.grW || now - c.grW > 1000) { c.grW = now; c.grD = 0; }
    n = Math.min(n, 4000 - c.grD); if (n <= 0) return; c.grD += n;
    const tg = Number.isInteger(m.tg) ? m.tg : -1;
    if (tg >= 0 && tg < 4) { if (GR.tot[tg] <= 0) return; GR.tot[tg] = Math.max(0, GR.tot[tg] - n); p.d += n * 0.5; if (GR.tot[tg] <= 0) sendAll(grState()); return; }
    if (GR.tot.some(h => h > 0)) return;            // shielded: break the totems first
    p.d += n; GR.hp -= n;
    if (!GR.half && GR.hp <= GR.max / 2 && GR.hp > 0) { GR.half = true; const t = Math.round(GR.tmax * 0.6); GR.tot = [t, t, t, t]; sendAll({ t: 'grshield' }); sendAll(grState()); }
    if (GR.hp <= 0) { GR.hp = 0; grFinish(true); }
    return;
  }
  if (m.t === 'grpick') {
    const i = m.i | 0, g = GR.gifts.get(i); if (!g || c.grCarry) return;
    GR.gifts.delete(i); c.grCarry = i; sendAll({ t: 'grgone', i, by: c.id }); return;
  }
  if (m.t === 'grret') {
    if (!c.grCarry) return; c.grCarry = null; GR.ret++; p.r++;
    if (GR.ret % GR_GOAL === 0) { GR.stun = now + GR_STUN; sendAll({ t: 'grstun' }); }
    sendAll(grState());
  }
}
let grLastSync = 0;
setInterval(() => {
  const now = Date.now(), ws = Math.floor(now / GR_EVERY) * GR_EVERY;
  if (!XMAS_ON()) { if (GR.ph !== 'off') grFinish(false, true); return; }
  if (GR.ph === 'off' && now - ws < GR_WARN + GR_FIGHT - 60e3 && GR.win !== ws) { GR.win = ws; grWarn(ws, ws + GR_WARN); }
  if (GR.ph === 'warn') { if (now >= GR.start) grFight(); else if (now - grLastSync > 5000) { grLastSync = now; sendAll(grState()); } return; }
  if (GR.ph !== 'fight') return;
  if (now >= GR.end) return grFinish(false);
  // more helpers arrive: Grumpus gets tougher (only goes up)
  const n = Math.max(1, grFighters().length), want = grHpFor(n);
  if (want > GR.max) { GR.hp += want - GR.max; GR.max = want; const tw = grTotFor(n); if (tw > GR.tmax) { GR.tot = GR.tot.map(h => h > 0 ? h + (tw - GR.tmax) : 0); GR.tmax = tw; } }
  if (now - grLastSync >= 500) { grLastSync = now; sendAll(grState()); }
  if (now >= GR.nextGift) { GR.nextGift = now + 9000; if (GR.gifts.size < 6) grGiftSpawn(); }
  if (now >= GR.nextAtk) {
    const low = GR.hp < GR.max * 0.25, stun = GR.stun > now; GR.nextAtk = now + (stun ? GR.stun - now + 1500 : low ? 1400 : 2100);
    if (stun) return;
    const tg = grFighters(); if (!tg.length) return;
    let k = Math.floor(Math.random() * 4); if (k === GR.lastK) k = (k + 1 + Math.floor(Math.random() * 3)) % 4; GR.lastK = k;
    sendAll({ t: 'gratk', k, tg: tg[Math.floor(Math.random() * tg.length)].id, s: Math.floor(Math.random() * 1e9) });
  }
}, 250);

// ---------- v75: The Forgotten Caverns. Each lobby has its own bats and its own Hollow Queen ----------
// The game sends cvin (0 = not in the cave, 1 = in the cave, 2 = in the Hollow Queen's room), cvhit (bat damage), cvagg (a bat wants to fight me),
// cvwall (I broke the lab wall) and cvbh (damage on the Queen). The server decides health, deaths, who a bat chases, attacks and rewards.
const CV_TYPES = 'ddddddffffffffbfbfbbbbbffbbbbbbbdddbbbbbbbgbgbgddddddddddddggbbffg';   // must match FCBATS in public/index.html
const CV_T = { d: { hp: 30, rs: 40e3, c: 3 }, f: { hp: 50, rs: 45e3, c: 5 }, b: { hp: 120, rs: 60e3, c: 10 }, g: { hp: 450, rs: 120e3, c: 30 } };
const CV_FIGHT = 6 * 60e3, CV_REST = 90e3, CV_LEN = [2.4, 4.4, 3.2, 7.5, 5, 7];
const CVL = new Map();
const CVOPEN = new Set();   // v77: lobbies where an owner opened the caverns early (owner panel)
function cvGet(lobby) {
  let L = CVL.get(lobby);
  if (!L) {
    L = { hp: [...CV_TYPES].map(t => CV_T[t].hp), dead: new Array(CV_TYPES.length).fill(0), hit: [...CV_TYPES].map(() => new Map()), tg: new Array(CV_TYPES.length).fill(null), wall: 0,
      b: { ph: 'sleep', id: 0, hp: 1, max: 1, end: 0, dmg: new Map(), nextAtk: 0, n: 0, last: -1, away: 0, sync: 0 } };
    CVL.set(lobby, L);
  }
  return L;
}
const cvMembers = (lobby, z = 1) => [...(lobbies.get(lobby) || [])].filter(c => (c.cvz | 0) >= z && c.readyState === 1);
function cvSend(lobby, m, z = 1) { const s = JSON.stringify(m); for (const c of cvMembers(lobby, z)) c.send(s); }
const cvBossState = b => ({ t: 'cvb', ph: b.ph, id: b.id, hp: Math.max(0, Math.round(b.hp)), max: b.max, end: b.end });
function cvState(L) {
  const now = Date.now();
  return { t: 'cv', hp: L.hp.map(Math.round), dead: L.dead.map((d, i) => d > now ? i : -1).filter(i => i >= 0),
    tg: L.tg.map((t, i) => t && t.u > now ? [i, t.id, t.u] : null).filter(Boolean), wall: L.wall > now ? L.wall : 0, b: cvBossState(L.b) };
}
function cvDrop(t) {
  const r = Math.random(), d = { c: CV_T[t].c };
  if (t === 'g') { if (r < 0.03) d.cos = 'c_batwings'; else if (r < 0.11) d.egg = Math.random() < 0.7 ? 2 : 3; }
  else if (t === 'b' && r < 0.025) d.egg = Math.random() < 0.6 ? 1 : 2;
  return d;
}
const cvHpFor = n => Math.min(400000, 90000 + 45000 * Math.max(0, n - 1));
function cvBossEnd(lobby, L, won) {
  const b = L.b, top = [...b.dmg.values()].sort((x, y) => y.d - x.d).slice(0, 5).map(p => ({ nm: p.nm, d: Math.round(p.d) }));
  b.ph = won ? 'dead' : 'sleep'; b.end = won ? Date.now() + CV_REST : 0; b.hp = b.max;
  if (!won) { cvSend(lobby, { t: 'cvbl', top }); cvSend(lobby, cvBossState(b)); return; }
  const ranked = [...b.dmg.entries()].sort((x, y) => y[1].d - x[1].d).map(e => e[0]);
  for (const c of lobbies.get(lobby) || []) {
    const i = c.did ? ranked.indexOf(c.did) : -1; let me = null;
    if (i >= 0) {
      const p = b.dmg.get(c.did);
      const cos = ['c_fangs']; if (i === 0 || Math.random() < 0.2) cos.push('c_queenwings');
      const r = Math.random();
      me = { rank: i + 1, d: Math.round(p.d), c: 150 + Math.min(350, Math.round(p.d / 150)) + (i === 0 ? 100 : 0), cos, egg: r < 0.03 ? 5 : r < 0.25 ? 4 : r < 0.6 ? 3 : 0 };
    }
    send(c, { t: 'cvbw', top, me });
  }
  cvSend(lobby, cvBossState(b));
}
function cvMsg(c, m) {
  if (!c.lobby) return;
  const L = cvGet(c.lobby), now = Date.now();
  if (m.t === 'cvin') { const was = c.cvz | 0; c.cvz = Math.max(0, Math.min(2, m.z | 0)); if (c.cvz && !was) send(c, cvState(L)); return; }
  if (!c.cvz) return;
  // at most 3000 bat damage a second per player
  if (!c.cvW || now - c.cvW > 1000) { c.cvW = now; c.cvD = 0; c.cvB = 0; }
  if (m.t === 'cvhit') {
    const i = m.i | 0; if (i < 0 || i >= L.hp.length || L.dead[i] > now) return;
    let n = Number(m.n); if (!Number.isFinite(n) || n <= 0) return; n = Math.min(n, 800, 3000 - c.cvD); if (n <= 0) return; c.cvD += n;
    L.hp[i] -= n; L.hit[i].set(c.id, now);
    if (L.hp[i] > 0) { cvSend(c.lobby, { t: 'cvh', i, hp: Math.round(L.hp[i]) }); return; }
    const t = CV_TYPES[i]; L.dead[i] = now + CV_T[t].rs; L.hp[i] = CV_T[t].hp; L.tg[i] = null;
    cvSend(c.lobby, { t: 'cvd', i, by: c.id });
    // everyone who helped in the last 20 seconds gets the reward (each rolls their own drop)
    for (const o of cvMembers(c.lobby)) { const ht = L.hit[i].get(o.id); if (ht && now - ht < 20000) send(o, { t: 'cvrw', i, d: cvDrop(t) }); }
    L.hit[i].clear(); return;
  }
  if (m.t === 'cvagg') {
    const i = m.i | 0; if (i < 0 || i >= L.hp.length || L.dead[i] > now) return;
    const t = L.tg[i]; if (t && t.u > now && t.id !== c.id) return;   // already chasing someone else
    const fresh = !t || t.id !== c.id || t.u - now < 7000;
    L.tg[i] = { id: c.id, u: now + 10000 }; if (fresh) cvSend(c.lobby, { t: 'cvag', i, tg: c.id, u: L.tg[i].u });
    return;
  }
  if (m.t === 'cvwall') { if (L.wall < now) { L.wall = now + 240000; cvSend(c.lobby, { t: 'cvw', u: L.wall }); } return; }
  if (m.t === 'cvbh') {
    const b = L.b; if (b.ph !== 'fight' || m.id !== b.id || !c.did || c.cvz < 2) return;
    let n = Number(m.n); if (!Number.isFinite(n) || n <= 0 || !AC.hit(c, n, 6000)) return; n = Math.min(n, 6000 - c.cvB); if (n <= 0) return; c.cvB += n;
    const p = b.dmg.get(c.did) || { nm: nameOf(c), d: 0 }; p.nm = nameOf(c); p.d += n; b.dmg.set(c.did, p);
    b.hp -= n; if (b.hp <= 0) cvBossEnd(c.lobby, L, true);
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [lobby, L] of CVL) {
    if (!lobbies.has(lobby)) { CVL.delete(lobby); continue; }
    const inCave = cvMembers(lobby);
    // bats come back
    for (let i = 0; i < L.dead.length; i++) if (L.dead[i] && L.dead[i] <= now) { L.dead[i] = 0; L.hp[i] = CV_T[CV_TYPES[i]].hp; cvSend(lobby, { t: 'cvr', i }); }
    const b = L.b;
    if (b.ph === 'dead' && now >= b.end) { b.ph = 'sleep'; cvSend(lobby, cvBossState(b)); }
    const ft = cvMembers(lobby, 2);
    if (b.ph === 'sleep' && ft.length) {
      b.ph = 'fight'; b.id = now; b.max = b.hp = cvHpFor(ft.length); b.end = now + CV_FIGHT; b.dmg = new Map(); b.nextAtk = now + 4000; b.n = 0; b.away = 0;
      cvSend(lobby, cvBossState(b)); continue;
    }
    if (b.ph !== 'fight') continue;
    if (!ft.length) { if (!b.away) b.away = now; if (now - b.away > 20000) { b.ph = 'sleep'; b.hp = b.max; cvSend(lobby, cvBossState(b)); } continue; }
    b.away = 0;
    if (now >= b.end) { cvBossEnd(lobby, L, false); continue; }
    // more fighters: she gets tougher (only goes up)
    const want = cvHpFor(ft.length); if (want > b.max) { b.hp += want - b.max; b.max = want; }
    if (now - b.sync >= 500) { b.sync = now; cvSend(lobby, cvBossState(b)); }
    if (now >= b.nextAtk) {
      const rage = b.hp < b.max * 0.35; b.n++;
      let k = b.n % 5 === 0 ? 5 : Math.floor(Math.random() * 4); if (k === b.last && k !== 5) k = (k + 1) % 4;
      if (b.hp < b.max * 0.5 && k !== 5 && Math.random() < 0.2) k = 4;
      b.last = k; b.nextAtk = now + (rage ? 1800 : 2600) + CV_LEN[k] * 600;
      cvSend(lobby, { t: 'cvba', k, tg: ft[Math.floor(Math.random() * ft.length)].id, s: Math.floor(Math.random() * 1e9) });
    }
    void inCave;
  }
}, 250);


// ---------- reindeer races: best times (top 10, saved in data/mod.json) and group races inside a lobby ----------
const RACES = new Map();   // lobby -> { id, at, list: [{ did, cid, nm, ms }], timer }
function raceLb() { return { t: 'rclb', list: (MOD.race || []).slice(0, 10).map(r => ({ nm: r.nm, ms: r.ms })) }; }
function raceRes(r, fin) { for (const c of lobbies.get(r.lobby) || []) send(c, { t: 'rcres', id: r.id, fin: fin ? 1 : 0, list: r.list.slice().sort((a, b) => a.ms - b.ms).slice(0, 8).map(e => ({ nm: e.nm, ms: e.ms, me: e.cid === c.id ? 1 : undefined })) }); }
function raceMsg(c, m) {
  if (!c.lobby || !c.did) return;
  if (m.t === 'rcreq') {
    const now = Date.now(), cur = RACES.get(c.lobby);
    if (cur && now < cur.at + 120000) return send(c, { t: 'rcmsg', msg: 'A group race is already on. Wait for it to finish!' });
    const r = { id: now, at: now + 10000, lobby: c.lobby, list: [] }; RACES.set(c.lobby, r);
    r.timer = setTimeout(() => { if (RACES.get(r.lobby) === r) { raceRes(r, true); RACES.delete(r.lobby); } }, 130000);
    for (const o of lobbies.get(c.lobby) || []) send(o, { t: 'rcgo', id: r.id, at: r.at, nm: nameOf(c) });
    return;
  }
  if (m.t === 'rcfin') {
    const ms = Math.round(Number(m.ms));
    if (!Number.isFinite(ms) || ms < 12000 || ms > 600000) return;
    if (!AC.raceOk(c, ms)) return;   // v128: they have to have been on a reindeer for that long
    if (!Array.isArray(MOD.race)) MOD.race = [];
    const nm = nameOf(c), old = MOD.race.find(r => r.did === c.did);
    if (!old || ms < old.ms) { if (old) { old.ms = ms; old.nm = nm; } else MOD.race.push({ did: c.did, nm, ms }); MOD.race.sort((a, b) => a.ms - b.ms); MOD.race.length = Math.min(MOD.race.length, 50); saveMod(); sendAll(raceLb()); }
    const r = RACES.get(c.lobby);
    if (r && m.grp === r.id && !r.list.some(e => e.did === c.did)) { r.list.push({ did: c.did, cid: c.id, nm, ms }); raceRes(r, false); }
  }
}

// owners and mods share one panel: everyone on staff sees the same players, bans and a log of what was done
const LOG = [];
const ERR = /already left|is gone|can't|not here|not banned|already here|Removing|old version|Only owners|Mods can/;
function say(admin, o) { const msg = o.msg; send(admin, { t: 'actok', msg }); if (!ERR.test(msg)) { LOG.unshift({ nm: nameOf(admin), msg, t: Date.now() }); if (LOG.length > 20) LOG.length = 20; } }
// v69: Co-Owners have the owner panel (rank 2), but only the main owner (Sky Crown code) can take Co-Owner away
// v70b: Kyle took the owner panel away from Co-Owners: they get the mod panel (rank 1), but mods still can't kick or ban them (target rank 2)
const rankOf = c => c.admin ? 3 : c.staff === 'owner' ? 2 : (c.staff === 'mod' || c.co) ? 1 : 0;
const roleName = c => { const r = rankOf(c); return r === 1 && c.co ? 'coowner' : ['', 'mod', 'owner', 'kyle'][r]; };
const tgtRank = o => Math.max(rankOf(o), o.co ? 2 : 0, roleOf(o) === 'Owner' ? 2 : roleOf(o) === 'Mod' ? 1 : 0);
function rePresence(o) { if (!o.state || !o.lobby) return; acShow(o, o.state); if (o.cc) o.state.cc = 1; else delete o.state.cc; if (o.co) o.state.co = 1; else delete o.state.co; if (o.nc) o.state.nc = o.nc; else delete o.state.nc;
  for (const p of lobbies.get(o.lobby) || []) if (p !== o) send(p, { t: 'p', id: o.id, d: o.state }); }
function sendRole(c) { const r = rankOf(c); send(c, { t: 'admin', ok: r > 0, role: roleName(c) }); if (r) send(c, statsFor(c, stats())); }
const ROLE_ACTS = new Set(['givemod', 'giveowner', 'unmod', 'unowner', 'givecc', 'takecc', 'givecoowner', 'takecoowner', 'giveog', 'namecol']);
const MOD_ACTS = new Set(['kick', 'ban', 'unban', 'timeout', 'repban', 'repdel']), KYLE_ACTS = new Set(['ordclear', 'ordback', 'ordgive', 'orddel']);
const GW_ACTS = new Set(['gwgive', 'gwset', 'gwfill']);
function findClient(id) { for (const o of wss.clients) if (o.id === id) return o; return null; }
// what the owner panel can give: egg, bird, Pecs, Christmas coins/items, a cosmetic, a mystery box
function giftOf(x) {
  x = x && typeof x === 'object' ? x : {};
  const egg = Number.isInteger(x.egg) && x.egg >= 1 && x.egg <= 5 ? x.egg : 0;
  const bird = typeof x.bird === 'string' && /^[a-z]{1,16}$/.test(x.bird) ? x.bird : '';
  const pecs = x.pecs === 'inf' || x.pecs === 'noinf' ? x.pecs : Number.isInteger(x.pecs) && x.pecs > 0 && x.pecs <= 1e7 ? x.pecs : undefined;
  const xcoins = Number.isInteger(x.xcoins) && x.xcoins > 0 && x.xcoins <= 1e6 ? x.xcoins : 0;
  const xitem = typeof x.xitem === 'string' && /^[a-z]_[a-z]{2,16}$/.test(x.xitem) ? x.xitem : '';
  const xreset = x.xreset === 'pres' ? 'pres' : '';
  const cos = typeof x.cos === 'string' && /^[a-z0-9_]{1,24}$/.test(x.cos) && !Object.hasOwn(GW_COS, x.cos) ? x.cos : '';
  const mystery = x.mystery === 1 ? 1 : 0;
  const eggr = x.eggr === 1 ? 1 : 0;
  if (!egg && !bird && pecs === undefined && !xcoins && !xitem && !xreset && !cos && !mystery && !eggr) return null;
  const g = {}; for (const [k, v] of Object.entries({ egg, bird, pecs, xcoins, xitem, xreset, cos, mystery, eggr })) if (v) g[k] = v;
  return g;
}
// ---------- v103: Giveaway panel: a limited stock of prizes only the main owner (Sky Crown code) can hand out, until the end of New Year's Day ----------
// Render's free plan wipes data/mod.json on restarts, so the counts are also kept in the owner's save. The owner's game hands its copy
// back when it connects, and nothing can be given before that. e goes up on every refill or stock change, so the newest copy wins;
// with the same e the higher "used" numbers win, so a restart can never bring prizes back.
const GW_END = process.env.GW_END ? Number(process.env.GW_END) : Date.UTC(2027, 0, 2, 6);   // midnight US Central after January 1, 2027
const GW_START = { pecs: 1000000, bird: 1000, sbird: 100, egg: 1000, myst: 1000, cos: 1000, xcoins: 1000000, xitem: 1000, gw_crown: 100, gw_shades: 100, gw_medal: 100, gw_wings: 100 };
const GW_KEYS = Object.keys(GW_START);
const GW_COS = { gw_crown: 'Firework Crown', gw_shades: '2027 Glasses', gw_medal: "Winner's Medal", gw_wings: 'Starlight Wings' };
const GW_BIRD = { pigeon: 'Pigeon', sparrow: 'Sparrow', crow: 'Crow', duck: 'Duck', mockingbird: 'Mockingbird', bluejay: 'Blue Jay', parrot: 'Parrot', owl: 'Owl', penguin: 'Penguin', flamingo: 'Flamingo', toucan: 'Toucan', peacock: 'Peacock' };
const GW_SBIRD = { pterodactyl: 'Pterodactyl', phoenix: 'Phoenix', goldking: 'Golden King', blossomfinch: 'Blossom Finch', thunderhawk: 'Thunder Hawk', frostwren: 'Frost Wren', lavaparrot: 'Lava Parrot', jadecrane: 'Jade Crane', starnight: 'Starry Nightingale', cottonpuff: 'Cotton Puff', royalswan: 'Royal Swan', rainbowlory: 'Rainbow Lory' };
const GW_EGG = ['', 'Speckled egg', 'Mossy egg', 'Sky egg', 'Royal egg', 'Shiny egg'];
const GW_MANY = { bird: 100, sbird: 100, egg: 50, myst: 50 };   // the most of one prize in one go (index.html has the same numbers)
const GW_CASH = 1000000;                                       // the most Pecs or Christmas Coins in one go
const gwMax = k => k === 'pecs' || k === 'xcoins' ? 100000000 : 100000;
const gwOpen = () => Date.now() < GW_END;
// a clean copy of a stock record: e = version, max/used = numbers per prize, got = who already has each giveaway cosmetic (scrambled ids)
function gwClean(o) {
  o = o && typeof o === 'object' ? o : {};
  const n = (v, hi, d) => Number.isSafeInteger(v) && v >= 0 ? Math.min(v, hi) : d;
  const g = { e: n(o.e, 1e9, 0), max: {}, used: {}, got: {} };
  for (const k of GW_KEYS) { g.max[k] = n((o.max || {})[k], gwMax(k), GW_START[k]); g.used[k] = n((o.used || {})[k], gwMax(k), 0); }
  for (const k in GW_COS) { const l = (o.got || {})[k]; g.got[k] = Array.isArray(l) ? [...new Set(l.filter(x => typeof x === 'string' && /^[\w-]{6}$/.test(x)))].slice(-150) : []; }
  return g;
}
let GW = gwClean(MOD.gw);
function gwSend(c) { send(c, { t: 'gw', gw: GW, end: GW_END }); }
function gwChanged() { MOD.gw = GW; saveMod(); for (const c of wss.clients) if (c.admin && c.gwHi) gwSend(c); }
function gwHi(c, o) {
  if (!gwOpen()) return;
  const b = gwClean(o), a = GW, w = b.e > a.e ? b : a, g = gwClean(w);
  if (a.e === b.e) for (const k of GW_KEYS) g.used[k] = Math.max(a.used[k], b.used[k]);
  for (const k in GW_COS) g.got[k] = [...new Set([...a.got[k], ...b.got[k]])].slice(-150);
  GW = g; c.gwHi = true; gwChanged();
}
// which stock a prize comes from, how much of it, and what to call it. x.q = how many in one go
function gwPrize(x) {
  x = x && typeof x === 'object' ? x : {};
  const cash = v => Number.isSafeInteger(v) && v > 0 && v <= GW_CASH, f = v => v.toLocaleString('en-US');
  if (cash(x.pecs)) return { k: 'pecs', n: x.pecs, g: { pecs: x.pecs }, nm: f(x.pecs) + ' Pecs' };
  if (cash(x.xcoins)) return { k: 'xcoins', n: x.xcoins, g: { xcoins: x.xcoins }, nm: f(x.xcoins) + ' Christmas Coins' };
  const many = (k, g, nm) => { const q = x.q === undefined ? 1 : x.q; return Number.isInteger(q) && q >= 1 && q <= GW_MANY[k] ? { k, n: q, g: q > 1 ? { ...g, q } : g, nm: q > 1 ? q + ' × ' + nm : nm } : null; };
  if (typeof x.bird === 'string') for (const [k, L] of [['bird', GW_BIRD], ['sbird', GW_SBIRD]]) if (Object.hasOwn(L, x.bird)) return many(k, { bird: x.bird }, L[x.bird]);
  if (Number.isInteger(x.egg) && x.egg >= 1 && x.egg <= 5) return many('egg', { egg: x.egg }, GW_EGG[x.egg]);
  if (x.mystery === 1) return many('myst', { mystery: 1 }, 'Mystery box');
  if (typeof x.cos === 'string' && Object.hasOwn(GW_COS, x.cos)) return { k: x.cos, n: 1, g: { cos: x.cos }, nm: GW_COS[x.cos] };
  // shop cosmetics and Christmas items: only the game knows the list, so the owner's game sends the name to show
  const nm = String(x.nm || '').replace(/[^\w '&.!-]/g, '').slice(0, 30);
  if (typeof x.cos === 'string' && /^[a-z0-9_]{1,24}$/.test(x.cos) && !x.cos.startsWith('gw_')) return { k: 'cos', n: 1, g: { cos: x.cos }, nm: nm || 'Cosmetic' };
  if (typeof x.xitem === 'string' && /^[a-z]_[a-z]{2,16}$/.test(x.xitem)) return { k: 'xitem', n: 1, g: { xitem: x.xitem }, nm: nm || 'Christmas item' };
  return null;
}
function gwAct(admin, m) {
  const no = msg => send(admin, { t: 'actok', msg });
  if (!gwOpen()) return no('The giveaway is over.');
  if (!admin.gwHi) return no('Still loading your giveaway stock. Try again.');
  if (m.a === 'gwfill') { GW.e++; for (const k of GW_KEYS) GW.used[k] = 0; gwChanged(); return no('Giveaway stock is full again.'); }
  if (m.a === 'gwset') {
    // change how many are left of one prize
    const k = String((m.x && m.x.k) || ''), left = m.x && m.x.left;
    if (!GW_KEYS.includes(k) || !Number.isSafeInteger(left) || left < 0) return;
    GW.e++; GW.max[k] = Math.min(gwMax(k), GW.used[k] + left); gwChanged(); return no('Stock changed.');
  }
  const o = findClient(m.id), z = gwPrize(m.x); if (!z) return;
  if (!o || !o.lobby) return no('That player already left. Nothing was used.');
  if (GW.max[z.k] - GW.used[z.k] < z.n) return no(GW.max[z.k] > GW.used[z.k] ? 'Not enough left for that. Only ' + (GW.max[z.k] - GW.used[z.k]).toLocaleString('en-US') + ' left.' : 'None left: ' + z.nm + '.');
  const id = o.did ? ogId(o.did) : '';
  if (GW_COS[z.k]) { if (GW.got[z.k].includes(id)) return no(nameOf(o) + ' already won the ' + z.nm + '. Nothing was used.'); if (id) GW.got[z.k].push(id); }
  GW.used[z.k] += z.n; gwChanged();
  pecGiven(o, z.g.pecs);
  send(o, { t: 'gift', ...z.g, gw: 1, nm: z.nm });
  chatSys('🎁 ' + nameOf(o) + ' won a giveaway prize: ' + z.nm + '!');
  return say(admin, { msg: nameOf(o) + ' won: ' + z.nm + '.' });
}
// owner panel fun things: launch, freeze, heal, knock out, super speed, moon jump, bring to the owner
const FUN_K = ['launch', 'freeze', 'heal', 'ko', 'speed', 'moon', 'bring', 'slow', 'fw', 'rain', 'fakeban', 'unfake', 'fakekick', 'scare', 'spin', 'invert', 'bounce', 'float', 'blind', 'disco', 'fart', 'fakeboss', 'fakegift'];
// fake ban is a prank: it works on anyone (owners and mods too) and never really bans
const FUN_RANKED = ['ko', 'freeze', 'slow'];
const FUN_ALL = { launch: 'Launched everyone into the sky!', freeze: 'Froze everyone for 5 seconds!', heal: 'Healed everyone!', ko: 'Knocked out everyone!', speed: 'Super speed for everyone!', moon: 'Moon jump for everyone!', bring: 'Brought everyone in your lobby to you!', slow: 'Everyone is slow for 30 seconds!', fw: 'Fireworks over everyone!', rain: 'Snow coins on everyone!', fakeban: 'Fake-banned everyone (prank)!', unfake: 'Ended the fake ban for everyone.', fakekick: 'Fake-kicked everyone (prank)!', scare: 'Scared everyone! 👹' };
const FUN_ONE = { launch: 'Launched ', freeze: 'Froze ', heal: 'Healed ', ko: 'Knocked out ', speed: 'Super speed for ', moon: 'Moon jump for ', bring: 'Brought ', slow: 'Slowed ', fw: 'Fireworks for ', rain: 'Snow coins for ', fakeban: 'Fake-banned (prank) ', unfake: 'Ended the fake ban for ', fakekick: 'Fake-kicked (prank) ', scare: 'Scared ' };
function funPos(x) { const p = x && Array.isArray(x.p) ? x.p : null; if (!p || p.length !== 3 || !p.every(v => Number.isFinite(v) && Math.abs(v) < 1e5)) return null; return p.map(v => Math.round(v * 100) / 100); }
function act(admin, m) {
  const rk = rankOf(admin);
  if (GW_ACTS.has(m.a)) { if (rk < 3) return send(admin, { t: 'actok', msg: 'Only the main owner has the Giveaway panel.' }); return gwAct(admin, m); }
  if (KYLE_ACTS.has(m.a) && rk < 3) return say(admin, { msg: 'Only the main owner can handle Cash App orders.' });
  if (!MOD_ACTS.has(m.a) && rk < 2) return say(admin, { msg: 'Only owners can do that. Mods can kick, ban and unban.' });
  // v69b: Kyle wants the Staff panel (giving roles, badges, OG, name colours) for owners only, not Co-Owners
  if (ROLE_ACTS.has(m.a) && roleName(admin) === 'coowner') return say(admin, { msg: 'Only owners can give roles, badges, OG or name colours.' });
  if (m.a === 'xdrop') {
    // owner panel: Santa drops a Christmas present for everyone right now
    XDROP = Date.now(); for (const o of wss.clients) send(o, { t: 'xdrop', at: XDROP });
    return say(admin, {msg: 'Santa is dropping a present!' });
  }
  if (m.a === 'fx') {
    // owner panel surprises for everyone: snow coin rain, fireworks show, snow party
    const k = String((m.x && m.x.k) || '');
    if (!['coinrain', 'fireworks', 'party'].includes(k)) return;
    sendAll({ t: 'fx', k, at: Date.now() });
    return say(admin, { msg: ({ coinrain: 'Snow coins are raining on everyone!', fireworks: 'Fireworks for everyone!', party: 'Snow party for everyone!' })[k] });
  }
  if (m.a === 'cvopen') {
    // v77: open or close the Forgotten Caverns early, only for the owner's own lobby
    if (!admin.lobby) return say(admin, { msg: 'Join a lobby first.' });
    const on = !!(m.x && m.x.on);
    if (on) CVOPEN.add(admin.lobby); else CVOPEN.delete(admin.lobby);
    for (const o of members(admin.lobby)) send(o, { t: 'cvopen', on: on ? 1 : 0, by: 1 });
    return say(admin, { msg: on ? 'Forgotten Caverns open in your lobby (' + admin.lobby + ').' : 'Forgotten Caverns closed again in your lobby.' });
  }
  if (m.a === 'xev') {
    // owner panel: start a Christmas event (Snowman Siege / Gloomlin Heist) for everyone
    const k = String((m.x && m.x.k) || '');
    if (!['siege', 'heist', 'stop'].includes(k)) return;
    sendAll({ t: 'xev', k });
    return say(admin, { msg: k === 'stop' ? 'Christmas event stopped.' : (k === 'siege' ? 'Snowman Siege' : 'Gloomlin Heist') + ' started for everyone!' });
  }
  if (m.a === 'pipe') {
    // secret metal pipe: a loud clang for your lobby (or everyone). Rate limited.
    const now = Date.now(); if (now - (admin.pipeT || 0) < 100) return; admin.pipeT = now;
    const all = m.x && m.x.w === 'all';
    for (const o of wss.clients) if (o !== admin && o.lobby && o.readyState === 1 && (all || o.lobby === admin.lobby)) send(o, { t: 'pipe' });
    return;
  }
  if (m.a === 'funall') {
    // owner panel: fun things for everyone (launch, freeze, heal)
    const k = String((m.x && m.x.k) || '');
    if (!FUN_K.includes(k)) return;
    const pos = funPos(m.x); if (k === 'bring' && !pos) return;
    let n = 0;
    for (const o of wss.clients) if (o.lobby && o.readyState === 1 && o !== admin) {
      if (k === 'bring' && o.lobby !== admin.lobby) continue;
      if (FUN_RANKED.includes(k) && tgtRank(o) >= rankOf(admin)) continue;
      if (k === 'speed') AC.fast(o);
      send(o, { t: 'fun', k, all: 1, p: pos || undefined }); n++;
    }
    return say(admin, { msg: (FUN_ALL[k] || 'Trolled everyone: ' + k + '!') + ' (' + n + ' players)' });
  }
  if (m.a === 'giftall') {
    // owner panel: give every player online the same gift
    const g = giftOf(m.x); if (!g) return;
    let n = 0; for (const o of wss.clients) if (o.lobby && o.readyState === 1) { pecGiven(o, g.pecs); send(o, { t: 'gift', ...g, all: 1 }); n++; }
    return say(admin, { msg: 'Gave everyone a gift (' + n + ' players).' });
  }
  if (m.a === 'world') {
    // owner panel: force time of day or weather for everyone for 30 minutes ('auto' goes back to normal)
    const w = String((m.x && m.x.w) || '');
    if (w === 'day' || w === 'night') WORLD.tod = w; else if (['clear', 'snow', 'rain', 'storm'].includes(w)) WORLD.wx = w; else if (w === 'auto') { WORLD.tod = null; WORLD.wx = null; } else return;
    WORLD.until = Date.now() + 30 * 60e3; for (const o of wss.clients) send(o, { t: 'world', w: WORLD });
    return say(admin, { msg: w === 'auto' ? 'Time and weather are back to normal.' : 'Set ' + ({ day: 'day', night: 'night', clear: 'clear sky', snow: 'snow', rain: 'rain', storm: 'a thunderstorm' })[w] + ' for everyone (30 minutes).' });
  }
  if (m.a === 'xstop') {
    // owner panel: stop the Santa event that is running (sleigh music, presents)
    XSTOP = Date.now(); for (const o of wss.clients) send(o, { t: 'xstop', at: XSTOP });
    return say(admin, {msg: 'Santa event stopped.' });
  }
  if (m.a === 'evstop') {
    const E = EVLOB.get(admin.lobby); if (!E || E.ph !== 'fight') return say(admin, { msg: 'Nobody is fighting the Tempest King in your lobby.' });
    evEnd(admin.lobby, E, false, true); return say(admin, { msg: 'Tempest King stopped.' });
  }
  if (m.a === 'unban') {
    const d = String(m.id || ''); const i = MOD.bans.indexOf(d); const nm1 = (MOD.banNames || {})[d] || 'Player';
    if (i < 0) return say(admin, {msg: 'That player is not banned.' });
    unbanDid(d); const nm = nm1;
    saveMod(); return say(admin, {msg: nm + ' is unbanned.' });
  }
  if (m.a === 'grstart') {
    if (!XMAS_ON()) return say(admin, { msg: 'Grumpus only comes at Christmas (Dec 1 to Dec 25).' });
    if (GR.ph === 'fight') return say(admin, { msg: 'Grumpus is already here.' });
    GR.win = Math.floor(Date.now() / GR_EVERY) * GR_EVERY; grWarn(Date.now(), Date.now() + 15000);
    return say(admin, { msg: 'Grumpus arrives at the North Pole in 15 seconds!' });
  }
  if (m.a === 'grstop') {
    if (GR.ph === 'off') return say(admin, { msg: 'Grumpus is not here right now.' });
    GR.win = Math.floor(Date.now() / GR_EVERY) * GR_EVERY; grFinish(false, true);
    return say(admin, { msg: 'Grumpus stopped.' });
  }
  if (m.a === 'evstart') {
    if (!admin.lobby) return; const E = evGet(admin.lobby);
    if (E.ph === 'fight') return say(admin, { msg: 'The Tempest King is already awake.' });
    E.ph = 'sleep'; evTell(admin.lobby, evState(E)); return say(admin, { msg: 'The Tempest King is ready. The fight starts when someone steps onto his tower.' });
  }
  if (m.a === 'ordclear' || m.a === 'ordback') {
    // orders the game already gave out: clear once the payment is in Cash App, or take the item back if it never came
    const code = String(m.id || '').toUpperCase(), o = MOD.orders[code];
    if (!o) return say(admin, {msg: 'That order is gone.' });
    delete MOD.orders[code]; MOD.done.push(code); if (MOD.done.length > 1000) MOD.done.splice(0, 200);
    if (m.a === 'ordback') { const to = deliverTo(o.did); if (to) sendOrder(to, { c: code, i: o.i, back: 1 }); else (MOD.deliver[o.did] = MOD.deliver[o.did] || []).push({ c: code, i: o.i, back: 1 }); }
    saveMod(); return say(admin, {msg: m.a === 'ordback' ? 'Took back ' + ORDER_ITEMS[o.i] + ' from ' + o.nm + '.' : 'Order ' + code + ' is paid. Done.' });
  }
  if (m.a === 'ordgive' || m.a === 'orddel') {
    const code = String(m.id || '').toUpperCase(), o = MOD.orders[code];
    if (!o) return say(admin, {msg: 'That order is gone.' });
    delete MOD.orders[code]; MOD.done.push(code); if (MOD.done.length > 1000) MOD.done.splice(0, 200);
    if (m.a === 'orddel') { saveMod(); return say(admin, {msg: 'Order ' + code + ' deleted.' }); }
    const to = deliverTo(o.did);
    if (to) sendOrder(to, { c: code, i: o.i }); else (MOD.deliver[o.did] = MOD.deliver[o.did] || []).push({ c: code, i: o.i });
    saveMod(); return say(admin, {msg: o.nm + (to ? ' got ' : ' gets it next time they play: ') + ORDER_ITEMS[o.i] });
  }
  if (m.a === 'unbanall') { MOD.bans = []; MOD.banNames = {}; MOD.banUntil = {}; MOD.banTO = {}; MOD.revoked = {}; saveMod(); return say(admin, {msg: 'Everyone is unbanned and roles are restored.' }); }
  if (m.a === 'repban' || m.a === 'repdel') {
    // v61 Reports panel: clear a report, or ban the reported player (online or offline) for a chosen time
    const r = (MOD.reports || []).find(q => String(q.id) === String(m.id || ''));
    if (!r) return say(admin, { msg: 'That report is gone.' });
    if (m.a === 'repdel') { r.done = 1; if (r.auto) (MOD.pecOk || (MOD.pecOk = {}))[r.tdid] = r.extra; saveMod(); return say(admin, { msg: r.k === 'bug' ? 'Bug report cleared.' : 'Report on ' + r.nm + ' cleared.' }); }
    if (r.k !== 'rep' || !r.tdid) return say(admin, { msg: 'That report has no player to ban.' });
    const t = deliverTo(r.tdid), trk = t ? tgtRank(t) : (r.trk || 0);
    if (trk >= rk) return say(admin, { msg: 'You can\'t ban ' + r.nm + ': they are ' + (trk >= 2 ? 'an owner.' : 'a mod.') });
    if (t && t.admin) return say(admin, { msg: r.nm + ' has your Sky Crown code, so the panel can\'t change them.' });
    const x = m.x && typeof m.x === 'object' ? m.x : {};
    const min = Number.isFinite(x.min) ? Math.max(0, Math.min(525600, Math.round(x.min))) : 0;
    const nm = t ? nameOf(t) : r.nm;
    if (!MOD.bans.includes(r.tdid)) MOD.bans.push(r.tdid); (MOD.banNames || (MOD.banNames = {}))[r.tdid] = nm; (MOD.banUntil || (MOD.banUntil = {}))[r.tdid] = min ? Date.now() + min * 60e3 : 0; (MOD.banTO || (MOD.banTO = {}))[r.tdid] = 0;
    for (const q of MOD.reports) if (q.tdid === r.tdid) q.done = 1;
    saveMod(); if (t) { send(t, banMsg(t)); t.close(); }
    return say(admin, { msg: nm + (min ? ' was banned for ' + durTxt(min) : ' was banned forever') + (t ? '.' : ' (they were offline).') });
  }
  const o = findClient(String(m.id || ''));
  if (!o) return say(admin, {msg: 'That player already left.' });
  const nm0 = nameOf(o);
  if (m.a === 'givemod' || m.a === 'giveowner') {
    const what = m.a === 'givemod' ? 'mod' : 'owner';
    if (o.did && MOD.revoked[o.did]) { MOD.revoked[o.did] = MOD.revoked[o.did].filter(w => w !== what); if (!MOD.revoked[o.did].length) delete MOD.revoked[o.did]; saveMod(); }
    if (!o.did) return say(admin, { msg: nm0 + ' has an old version of the game. Ask them to reload, then try again.' });
    (o.pass || (o.pass = {}))[what] = true; for (const q of MOD.reports || []) if (q.ac && q.tdid === o.did && /^🛡️ Says they are/.test(q.tx)) q.done = 1; saveMod();
    send(o, { t: 'grant', what, k: passTok(o.did, what) }); return say(admin, {msg: nm0 + (what === 'mod' ? ' is a Mod now.' : ' is an Owner now.') });
  }
  if (m.a === 'givecc' || m.a === 'takecc') {
    // owners only (not in MOD_ACTS). Works on anyone, the owner too.
    const give = m.a === 'givecc';
    if (!o.did) return say(admin, { msg: nm0 + ' has an old version of the game. Ask them to reload, then try again.' });
    if (!MOD.cc) MOD.cc = {}; if (!MOD.ccOff) MOD.ccOff = {};
    if (give) { delete MOD.ccOff[o.did]; MOD.cc[o.did] = nm0; o.cc = true; send(o, { t: 'grant', what: 'cc', tok: ccTok(o.did) }); }
    else { delete MOD.cc[o.did]; MOD.ccOff[o.did] = 1; o.cc = false; send(o, { t: 'ccoff' }); }
    saveMod();
    rePresence(o);
    if (give) chatSys('🎬 ' + nm0 + ' is now a Peiro Content Creator!');
    return say(admin, { msg: give ? nm0 + ' is a Content Creator now 🎬' : nm0 + ' is not a Content Creator anymore.' });
  }
  if (m.a === 'givecoowner' || m.a === 'takecoowner') {
    // v69 Staff panel: Co-Owner = owner panel + gold-orange tag and chest badge. Any owner can give it; only the main owner can take it from someone else.
    const give = m.a === 'givecoowner';
    if (!o.did) return say(admin, { msg: nm0 + ' has an old version of the game. Ask them to reload, then try again.' });
    if (!give && o !== admin && rk < 3) return say(admin, { msg: 'Only the main owner can take Co-Owner away.' });
    if (!give && o.admin) return say(admin, { msg: nm0 + ' has your Sky Crown code, so the panel can\'t change them.' });
    if (!MOD.co) MOD.co = {}; if (!MOD.coOff) MOD.coOff = {};
    if (give) { delete MOD.coOff[o.did]; MOD.co[o.did] = nm0; o.co = true; send(o, { t: 'grant', what: 'coowner', tok: roleTok(o.did, 'co') }); }
    else { delete MOD.co[o.did]; MOD.coOff[o.did] = 1; o.co = false; send(o, { t: 'cooff' }); }
    saveMod(); sendRole(o); rePresence(o);
    if (give) chatSys('🔱 ' + nm0 + ' is now a Peiro Co-Owner!');
    return say(admin, { msg: give ? nm0 + ' is a Co-Owner now 🔱' : nm0 + ' is not a Co-Owner anymore.' });
  }
  if (m.a === 'giveog') {
    // v69 Staff panel: give the OG Bundle (OG Raven + OG Cap, Shades and Chain) to someone who missed the first 100
    if (!o.did) return say(admin, { msg: nm0 + ' has an old version of the game. Ask them to reload, then try again.' });
    o.ogWait = false; ogAdd(ogId(o.did));
    send(o, { t: 'oggive', n: 0 }); return say(admin, { msg: nm0 + ' got the OG Bundle 😎' });
  }
  if (m.a === 'namecol') {
    // v69 Staff panel: a special name colour on their name tag ('none' takes it away)
    const col = String((m.x && m.x.c) || '');
    if (col !== 'none' && !NAME_COLS.includes(col)) return;
    if (!o.did) return say(admin, { msg: nm0 + ' has an old version of the game. Ask them to reload, then try again.' });
    if (!MOD.ncOff) MOD.ncOff = {};
    if (col === 'none') { MOD.ncOff[o.did] = 1; o.nc = ''; send(o, { t: 'ncoff' }); }
    else { delete MOD.ncOff[o.did]; o.nc = col; send(o, { t: 'grant', what: 'nc', c: col, tok: roleTok(o.did, 'nc:' + col) }); }
    saveMod(); rePresence(o);
    return say(admin, { msg: col === 'none' ? nm0 + '\'s name colour is back to normal.' : nm0 + ' has a ' + col + ' name now 🎨' });
  }
  if (m.a === 'fun') {
    const k = String((m.x && m.x.k) || '');
    if (!FUN_K.includes(k)) return;
    const pos = funPos(m.x); if (k === 'bring' && !pos) return;
    if (FUN_RANKED.includes(k) && o !== admin && tgtRank(o) >= rk) return say(admin, { msg: 'You can\'t do that to ' + nm0 + '.' });
    if (k === 'bring' && o.lobby !== admin.lobby) return say(admin, { msg: nm0 + ' is in another lobby.' });
    if (k === 'speed') AC.fast(o);
    send(o, { t: 'fun', k, p: pos || undefined }); return say(admin, { msg: (FUN_ONE[k] || 'Trolled (' + k + ') ') + nm0 + '.' });
  }
  if (m.a === 'gift') {
    const g = giftOf(m.x); if (!g) return;
    pecGiven(o, g.pecs);
    send(o, { t: 'gift', ...g });
    return say(admin, {msg: 'Sent to ' + nm0 + '.' });
  }
  if (o !== admin && ['kick', 'ban', 'timeout', 'unmod', 'unowner'].includes(m.a) && tgtRank(o) >= rk) return say(admin, { msg: 'You can\'t do that to ' + nameOf(o) + ': they are ' + (tgtRank(o) >= 2 ? 'an owner.' : 'a mod.') });
  if (o.admin) return say(admin, {msg: nameOf(o) + ' has your Sky Crown code, so the panel can\'t change them.' });
  const nm = nameOf(o);
  if (m.a === 'kick') { send(o, { t: 'kicked' }); o.close(); return say(admin, {msg: nm + ' was kicked.' }); }
  if (m.a === 'ban' || m.a === 'timeout') {
    // minutes: 0 = forever (ban only)
    const x = m.x && typeof m.x === 'object' ? m.x : {};
    let min = Number.isFinite(x.min) ? Math.max(0, Math.min(525600, Math.round(x.min))) : 0;
    if (m.a === 'timeout' && !min) min = 10;
    if (o.did) { if (!MOD.bans.includes(o.did)) MOD.bans.push(o.did); (MOD.banNames || (MOD.banNames = {}))[o.did] = nm; (MOD.banUntil || (MOD.banUntil = {}))[o.did] = min ? Date.now() + min * 60e3 : 0; (MOD.banTO || (MOD.banTO = {}))[o.did] = m.a === 'timeout' ? 1 : 0; }
    saveMod(); send(o, banMsg(o)); o.close();
    return say(admin, { msg: nm + (m.a === 'timeout' ? ' was timed out for ' + durTxt(min) + '.' : min ? ' was banned for ' + durTxt(min) + '.' : ' was banned forever.') });
  }
  if (m.a === 'unmod' || m.a === 'unowner') {
    const what = m.a === 'unmod' ? 'mod' : 'owner';
    if (o.did) { const r = MOD.revoked[o.did] || (MOD.revoked[o.did] = []); if (!r.includes(what)) r.push(what); saveMod(); }
    if (o.pass) o.pass[what] = false;
    if (o.staff === what) { o.staff = null; sendRole(o); } rePresence(o);
    send(o, { t: 'revoke', what });
    if (o.pendingRevoke) clearTimeout(o.pendingRevoke.timer);
    o.pendingRevoke = { admin, timer: setTimeout(() => { o.pendingRevoke = null; say(admin, {msg: nm + ' has an old version of the game. Ask them to reload, then try again.' }); }, 4000) };
    return say(admin, {msg: 'Removing...' });
  }
}
function durTxt(min) { const u = [[525600, 'year'], [43200, 'month'], [1440, 'day'], [60, 'hour'], [1, 'minute']]; for (const [n, w] of u) if (min >= n && min % n === 0 || n === 1) { const k = Math.round(min / n); return k + ' ' + w + (k === 1 ? '' : 's'); } }
function nameOf(c) { const n = c.state && typeof c.state.nm === 'string' ? c.state.nm.replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 16) : ''; return n || 'Player ' + c.id.slice(1); }
function roleOf(c) { return c.state && (c.state.ro === 'Owner' || c.state.ro === 'Mod') ? c.state.ro : ''; }
const lobName = name => name.startsWith('public-') ? 'Public ' + name.slice(7) : 'Code ' + name.replace(/^peiro-/, '').toUpperCase();
function stats() {
  const list = [];
  for (const [name, set] of lobbies) if (set.size) list.push({ n: name.startsWith('public-') ? 'Public ' + name.slice(7) : name.replace(/^peiro-/, '').toUpperCase(), c: set.size, pub: name.startsWith('public-'),
    players: [...set].slice(0, 40).map(o => ({ id: o.id, nm: nameOf(o), ro: roleOf(o), k: o.admin ? 1 : 0, cc: o.cc ? 1 : 0, co: o.co ? 1 : 0, og: o.did && OGS.has(ogId(o.did)) ? 1 : 0, nc: o.nc || undefined })) });
  list.sort((a, b) => (b.pub - a.pub) || (b.c - a.c));
  // v61: open reports for the Reports panel, with whether the reported player is online (and in which lobby) right now
  const reps = (MOD.reports || []).filter(r => !r.done).slice(-40).reverse().map(r => {
    if (!r.id) r.id = MOD.repN = (MOD.repN || 0) + 1;
    const o = r.k === 'rep' && r.tdid ? deliverTo(r.tdid) : null, on = !!(o && o.lobby);
    return { id: r.id, k: r.k, by: r.by, nm: r.nm, tx: r.tx, t: r.t, l: r.lobby, trk: r.trk || 0, on: on ? 1 : 0, pid: on ? o.id : undefined, lk: on ? o.lobby : undefined, ol: on ? lobName(o.lobby) : undefined, bn: r.tdid && banLeft(r.tdid) >= 0 ? 1 : 0 };
  });
  return { t: 'stats', reps, log: LOG.slice(0, 8).map(l => ({ nm: l.nm, msg: l.msg, t: l.t })), total: wss.clients.size, lobbies: list, bans: MOD.bans.filter(d => banLeft(d) >= 0).slice(-60).reverse().map(d => ({ d, nm: (MOD.banNames || {})[d] || 'Player', u: (MOD.banUntil || {})[d] || 0, to: (MOD.banTO || {})[d] ? 1 : 0 })), world: WORLD, ev: [...EVLOB.values()].some(E => E.ph === 'fight') ? 1 : 0, gr: GR.ph, orders: Object.values(MOD.orders).sort((a, b) => a.t - b.t).slice(0, 40).map(o => ({ c: o.c, nm: o.nm, it: ORDER_ITEMS[o.i], t: o.t, g: o.given ? 1 : 0 })) };
}
function statsFor(c, s) { return c.admin ? s : Object.assign({}, s, { orders: [] }); }
setInterval(() => { let s = null; for (const c of wss.clients) if (rankOf(c) > 0) send(c, statsFor(c, s || (s = stats()))); }, 2000);

// v66: players who left the game but whose connection is still open (headset taken off, app closed, Quest asleep)
// stop sending updates. After 20 s with no update, everyone else removes their monkey and birds (their island stays).
// If they come back, their next update shows them again. After 3 minutes gone, the connection is closed so their lobby
// spot and sky island are free again (their game reconnects on its own if they come back).
const AWAY_MS = 20000, GONE_MS = 180000;
setInterval(() => {
  const now = Date.now();
  for (const c of wss.clients) {
    if (!c.lobby || !c.state) continue;
    const idle = now - (c.lastP || now);
    if (idle > GONE_MS) { leave(c); c.close(); setTimeout(() => { if (c.readyState !== 3) c.terminate(); }, 5000); continue; }
    if (idle > AWAY_MS && !c.away) {
      c.away = true; tradeDrop(c); btDrop(c);
      for (const o of lobbies.get(c.lobby) || []) if (o !== c) send(o, { t: 'left', id: c.id });
    }
  }
}, 5000);

// drop dead connections
setInterval(() => { for (const c of wss.clients) { if (!c.isAlive) { c.terminate(); continue; } c.isAlive = false; c.ping(); } }, 25000);

server.listen(PORT, () => console.log('Peiro server on port ' + PORT));

// v80: keep the server awake. Render's free plan puts a server to sleep after 15 quiet minutes, and waking it takes
// 30-60 seconds of black screen (Meta's review wants something visible within 4 seconds). Pinging our own public
// address every 10 minutes counts as a visit, so it never falls asleep. One always-on server fits Render's 750 free hours.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.KEEP_AWAKE_URL;
if (SELF_URL) setInterval(() => {
  try { require(SELF_URL.startsWith('https') ? 'https' : 'http').get(SELF_URL.replace(/\/$/, '') + '/health', r => r.resume()).on('error', () => {}); } catch {}
}, 10 * 60 * 1000).unref();
