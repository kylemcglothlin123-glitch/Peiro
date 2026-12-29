// ---------- v128: anti-cheat. Everything here runs on the server, so it costs the headset nothing ----------
// The game runs on the player's own device, so a hacked game can say anything it likes. The server checks what it hears:
//   move   - nobody goes faster than the fastest bird, and nobody teleports over and over
//   boss   - hits that no bird can do, or boss after boss dying in seconds
//   pecs   - Pecs that show up without being bought, won, traded or given
//   data   - broken or huge numbers that could freeze other players' games
// What happens: the cheat is blocked, it lands on the Reports panel, and after 3 strikes the player is kicked (then timed out for
// 10 minutes each time they do it again). It never bans anyone for good: that stays with the owner and mods.
const STRIKES = 3, STRIKE_MS = 10 * 60e3, OUT_MIN = 10;
// metres per second along the ground. The fastest legal ride is a level 25 bird flying at a sprint: 24 x 1.36 = 33.
const RIDE_MAX = 42, FOOT_MAX = 30, GIFT = 2.4;
const WIN_MS = 5000, WIN_BAD = 3;         // too fast in 3 checks of 5 seconds in a row (one slow-internet jump is fine)
const TP_STEP = 25, TP_MAX = 12;          // more than 12 jumps in a minute (tunnels, portals and respawns are far fewer)
const HIT_MAX = 200000;                   // one report of boss damage: the best real one is well under 50,000
const PEC_STEP = 500, PEC_SUM = 3000;     // Pecs from nowhere: in one go, and in total per hour
const KILL_MS = 120e3, KILL_BIG = 6, KILL_ALL = 24;

const isPos = p => Array.isArray(p) && p.length === 3 && p.every(v => typeof v === 'number' && Math.abs(v) < 20000);
// every value small and finite, nothing nested deep
function sane(v, d = 0) {
  if (v === null || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) < 1e7;
  if (typeof v === 'string') return v.length <= 64;
  if (typeof v !== 'object' || d > 3) return false;
  const l = Array.isArray(v) ? v : Object.values(v);
  return l.length <= 50 && l.every(x => sane(x, d + 1));
}

// io: { isStaff(c), report(c, text), warn(c, text), kick(c, minutes) }
module.exports = function (io, clock = Date.now) {
  const seen = new Map();   // device id -> { s: times of strikes, kicks: times of kicks }, so leaving and coming back doesn't clear it
  const rec = c => { const k = c.did || c.id; let r = seen.get(k); if (!r) seen.set(k, r = { s: [], kicks: [] }); return r; };
  const clean = () => { const now = clock(); for (const [k, r] of seen) { r.s = r.s.filter(t => now - t < STRIKE_MS); r.kicks = r.kicks.filter(t => now - t < 864e5); if (!r.s.length && !r.kicks.length) seen.delete(k); } };
  function strike(c, what) {
    const now = clock(), r = rec(c); r.s = r.s.filter(t => now - t < STRIKE_MS); r.s.push(now);
    io.report(c, what);
    if (r.s.length < STRIKES) return io.warn(c, 'Anti-cheat: ' + what + '. Stop, or you will be kicked.');
    r.s = []; r.kicks = r.kicks.filter(t => now - t < 864e5); r.kicks.push(now);
    io.kick(c, r.kicks.length > 1 ? OUT_MIN : 0);
  }
  const A = {
    clean, strike,
    // A new position came in. Returns false when other players shouldn't get it (broken data, or going much too fast)
    move(c, d) {
      if (!sane(d)) { const now = clock(); if (now - (c.acBad || 0) > 20000) { c.acBad = now; strike(c, 'Sends broken data'); } return false; }
      if (d.gb && (!Array.isArray(d.gb) || !isPos(d.gb[3]) || Math.abs(d.gb[5]) > 5)) delete d.gb;
      for (const k of ['L', 'R', 'mp', 'dm']) if (d[k] && !isPos(d[k])) d[k] = null;
      if (!d.h) return true;                       // sent while changing lobbies
      if (!isPos(d.h)) return false;
      if (io.isStaff(c)) { c.acM = null; return true; }
      const now = clock(), x = d.h[0], z = d.h[2];
      let m = c.acM; if (!m) { c.acM = { x, z, t: now, t0: now, dist: 0, ride: false, bad: 0, tp: [] }; return true; }
      const step = Math.hypot(x - m.x, z - m.z), dt = (now - m.t) / 1000, k = c.acFast > now ? GIFT : 1;
      m.x = x; m.z = z; m.t = now; if (d.rb || d.rd) m.ride = true;
      if (step > Math.max(TP_STEP, RIDE_MAX * k * dt + 10)) {
        m.tp = m.tp.filter(t => now - t < 60e3); m.tp.push(now);
        if (m.tp.length > TP_MAX) { m.tp = []; strike(c, 'Teleport hack'); }
      } else m.dist += step;
      if (now - m.t0 >= WIN_MS) {
        const sp = m.dist / ((now - m.t0) / 1000), max = (m.ride ? RIDE_MAX : FOOT_MAX) * k;
        m.bad = sp > max ? m.bad + 1 : 0; m.sp = Math.round(sp); m.t0 = now; m.dist = 0; m.ride = !!(d.rb || d.rd);
        if (m.bad >= WIN_BAD) { m.bad = 0; c.acHold = now + WIN_MS * 2; strike(c, 'Speed hack (' + m.sp + ' meters a second)'); }
      }
      return !(c.acHold > now);
    },
    // the owner gave them super speed for 30 seconds
    fast(c) { c.acFast = clock() + 40e3; },
    // damage on a shared boss (Sky Boss, Grumpus, Hollow Queen). cap = the most the server counts per second
    hit(c, n, cap) {
      if (io.isStaff(c)) return true;
      const now = clock();
      if (n > HIT_MAX) { if (now - (c.acHitT || 0) > 5000) { c.acHitT = now; strike(c, 'Impossible boss damage'); } return false; }
      // at the limit every single second for 30 seconds: attacks have to recharge, so a real bird can't
      const h = c.acH || (c.acH = { t: now, n: 0, run: 0 });
      if (now - h.t >= 1000) { h.run = h.n >= cap && now - h.t < 2500 ? h.run + 1 : 0; h.t = now; h.n = 0; if (h.run >= 30) { h.run = 0; strike(c, 'Non-stop boss damage'); } }
      h.n += n; return true;
    },
    // a boss in a boss map just went down to f (0 = beaten). k 0-4 are the big ones
    kill(c, k, f) {
      if (c.acHold > clock()) return false;
      if (f > 0 || io.isStaff(c)) return true;
      const now = clock(), l = c.acK = (c.acK || []).filter(q => now - q.t < KILL_MS);
      // the same boss is reported by everyone who sees it fall, and may be sent twice
      if (l.some(q => q.k === k && now - q.t < 3000)) return true;
      l.push({ k, t: now });
      if (l.filter(q => q.k < 5).length < KILL_BIG && l.length < KILL_ALL) return true;
      c.acK = []; strike(c, 'Beats bosses impossibly fast'); return false;
    },
    // Pecs that the server knows about (bought, given, traded): these are fine
    pecsOk(c, n) { if (n > 0) c.acPA = (c.acPA || 0) + n; },
    // their game says how many Pecs they have now
    pecs(c, n) {
      const was = c.acP; c.acP = n;
      if (was === undefined || io.isStaff(c) || n <= was) return;
      let up = n - was; const known = Math.min(up, c.acPA || 0); c.acPA = (c.acPA || 0) - known; up -= known; if (!up) return;
      const now = clock(); if (!(now - c.acPT < 3600e3)) { c.acPT = now; c.acPS = 0; } c.acPS += up;
      if (up <= PEC_STEP && c.acPS <= PEC_SUM) return;
      const x = up > PEC_STEP ? up : c.acPS; c.acPS = 0; c.acPX = true;
      io.report(c, 'Got ' + x.toLocaleString('en-US') + ' Pecs out of nowhere');
    },
    // someone whose Pecs came out of nowhere can't hand them to other players
    pecsLocked: c => !!c.acPX && !io.isStaff(c),
    // race time: they must have been on a reindeer for (almost) that long
    ride(c, d) { const now = clock(); if (d.rd) { if (!c.acRd || now - c.acRdL > 6000) c.acRd = now; c.acRdL = now; } },
    raceOk(c, ms) { return !!c.acRd && clock() - c.acRdL < 6000 && c.acRdL - c.acRd >= ms - 4000; },
  };
  return A;
};
