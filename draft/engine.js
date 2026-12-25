// Draft engine: who to pick and why. Pure functions, no page code, so scripts/draft_backtest.mjs can use it too.
//
// Each suggestion is tested by playing out the rest of the draft many times. The other teams pick close
// to ESPN's order (with some randomness, and filling the positions they need); you pick by a simple
// value rule. A suggestion's score is how good your finished roster is on average if you take him now.
(function (root) {
  const SLOT_POS = { 0: ["QB"], 2: ["RB"], 3: ["RB", "WR"], 4: ["WR"], 5: ["WR", "TE"], 6: ["TE"], 7: ["QB", "RB", "WR", "TE"], 16: ["D/ST"], 17: ["K"], 23: ["RB", "WR", "TE"] };
  const POSITIONS = ["QB", "RB", "WR", "TE", "K", "D/ST"];
  const FLEX = new Set(["RB", "WR", "TE"]);
  // How much of a backup's value (points above a waiver pickup) you expect to use over a season:
  // byes, injuries and starters who disappoint.
  const BENCH = { flex: [0.5, 0.35, 0.25, 0.15, 0.1, 0.05], QB: [0.15] };
  const NOISE = 0.18; // how far the other teams stray from ESPN's order

  function rng(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  const gauss = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

  // league: { slots, teamCount }. Returns everything the other functions need.
  function setup(pool, league) {
    const starters = []; // each starting slot's allowed positions, strict slots first
    let rounds = 0;
    for (const [id, n] of Object.entries(league.slots)) {
      if (Number(id) !== 21) rounds += n; // IR isn't drafted
      if (SLOT_POS[id]) for (let i = 0; i < n; i++) starters.push(SLOT_POS[id]);
    }
    starters.sort((a, b) => a.length - b.length);
    const players = pool.map((p) => ({ ...p, market: p.adp ?? p.rank }));
    // A player's value averages ESPN's projection with what the drafting market thinks of him. A rank becomes
    // points through ESPN's own curve: the 5th RB drafted is worth what ESPN projects for its 5th-best RB.
    // Leaning on the market matters because projections are slow to reflect injuries and lost jobs.
    for (const pos of POSITIONS) {
      const group = players.filter((p) => p.pos === pos);
      const curve = group.map((p) => p.proj).sort((a, b) => b - a);
      const views = new Map(group.map((p) => [p, [p.proj]]));
      for (const key of ["market", "fp"]) group.filter((p) => p[key]).sort((a, b) => a[key] - b[key]).forEach((p, i) => views.get(p).push(curve[i]));
      for (const [p, v] of views) p.val = v.reduce((x, y) => x + y, 0) / v.length;
    }
    players.sort((a, b) => a.market - b.market);
    players.forEach((p, i) => { p.i = i; p.order = i + 1; });
    const byPos = Object.fromEntries(POSITIONS.map((pos) => [pos, players.filter((p) => p.pos === pos).sort((a, b) => b.val - a.val)]));
    // Waiver level: the best player at each position you could expect to still find after the draft.
    const drafted = players.slice(0, league.teamCount * rounds);
    const waiver = {};
    for (const pos of POSITIONS) {
      const n = pos === "K" || pos === "D/ST" ? league.teamCount : Math.max(league.teamCount, drafted.filter((p) => p.pos === pos).length);
      const next = byPos[pos].slice(n, n + 3);
      waiver[pos] = next.length ? next.reduce((s, p) => s + p.val, 0) / next.length : 0;
    }
    for (const p of players) p.vor = p.val - waiver[p.pos];
    for (const pos of POSITIONS) {
      let tier = 1, head = 0; // a new tier starts once a player falls well short of the tier's best
      const list = byPos[pos], top = Math.max(1, list[0]?.vor || 1);
      list.forEach((p, i) => { p.posRank = i + 1; if (list[head].val - p.val > top * 0.1) { tier++; head = i; } p.tier = tier; });
    }
    return { players, byPos, waiver, starters, rounds, teamCount: league.teamCount, total: rounds * league.teamCount,
      byId: new Map(players.map((p) => [p.id, p])) };
  }

  // Snake order: which draft position (0-based) makes overall pick k (0-based).
  const seatAt = (k, n) => { const r = Math.floor(k / n), i = k % n; return r % 2 ? n - 1 - i : i; };
  function nextPickOf(seat, from, S) {
    for (let k = from; k < S.total; k++) if (seatAt(k, S.teamCount) === seat) return k;
    return null;
  }

  // Best lineup from a roster; returns who starts and which slots stay empty.
  function lineup(roster, S) {
    const left = [...roster].sort((a, b) => b.vor - a.vor);
    const start = [], open = [];
    for (const allowed of S.starters) {
      const i = left.findIndex((p) => allowed.includes(p.pos));
      if (i < 0) open.push(allowed); else start.push(left.splice(i, 1)[0]);
    }
    return { start, bench: left, open };
  }
  // Starting slots a roster can't fill yet.
  function openSlots(roster, S) {
    const n = {};
    for (const p of roster) n[p.pos] = (n[p.pos] || 0) + 1;
    return S.starters.filter((allowed) => { const pos = allowed.find((x) => n[x] > 0); if (pos) n[pos]--; return !pos; });
  }
  // Points above a team of waiver pickups: full value for starters, part value for backups.
  function rosterScore(roster, S) {
    const { start, bench } = lineup(roster, S);
    let s = 0, f = 0, q = 0;
    for (const p of start) s += p.vor;
    for (const p of bench) {
      if (FLEX.has(p.pos)) s += (BENCH.flex[f++] || 0) * Math.max(0, p.vor);
      else if (p.pos === "QB") s += (BENCH.QB[q++] || 0) * Math.max(0, p.vor);
    }
    return s;
  }

  // Positions a team may take, given what it has and how many picks it has left.
  function allowedFor(roster, picksLeft, S) {
    const open = openSlots(roster, S);
    if (open.length >= picksLeft) return new Set(open.flat()); // must fill the starting lineup
    const has = (pos) => roster.reduce((n, p) => n + (p.pos === pos), 0);
    const ok = new Set(["RB", "WR"]);
    const superflex = S.starters.some((a) => a.length > 1 && a.includes("QB"));
    if (has("QB") < (superflex ? 3 : 2)) ok.add("QB");
    if (has("TE") < 2) ok.add("TE");
    for (const pos of ["K", "D/ST"]) if (open.some((a) => a[0] === pos)) ok.add(pos);
    return ok;
  }

  // The order the other teams see in one simulated draft.
  function roomOrder(S, r, noise = NOISE) {
    const key = S.players.map((p) => p.order * Math.exp(noise * gauss(r)) + gauss(r) * 1.5);
    return S.players.map((_, i) => i).sort((a, b) => key[a] - key[b]);
  }
  function roomPick(order, taken, roster, picksLeft, r, S) {
    const ok = allowedFor(roster, picksLeft, S);
    const filled = (pos) => (pos === "QB" || pos === "TE") && roster.some((p) => p.pos === pos);
    let fallback = null;
    for (const i of order) {
      if (taken[i]) continue;
      const p = S.players[i];
      if (!ok.has(p.pos)) continue;
      fallback ??= p;
      if (picksLeft > 3 && filled(p.pos) && r() < 0.75) continue; // few teams want a second QB or TE early
      return p;
    }
    return fallback;
  }

  // Quick rule for your later picks: take the position that loses the most value if you wait a turn.
  function quickPick(roster, taken, picksLeft, gap, S) {
    const ok = allowedFor(roster, picksLeft, S);
    const gone = new Set(); // players likely taken before your next pick
    for (let i = 0; i < S.players.length && gone.size < gap; i++) if (!taken[i]) gone.add(i);
    const base = rosterScore(roster, S);
    let best = null, bestScore = -Infinity;
    for (const pos of ok) {
      const now = S.byPos[pos].find((p) => !taken[p.i]);
      if (!now) continue;
      const later = S.byPos[pos].find((p) => p !== now && !taken[p.i] && !gone.has(p.i));
      const g = rosterScore([...roster, now], S) - base;
      const l = later && picksLeft > 1 ? rosterScore([...roster, later], S) - base : 0;
      const score = g - 0.8 * l;
      if (score > bestScore) { best = now; bestScore = score; }
    }
    return best;
  }

  // Play the draft from pick k. `first` is your pick at k, if you're fixing one.
  function playOut(S, k, me, rosters, taken, { order, seed }, first, stopAt = S.total) {
    const r = rng(seed);
    for (; k < stopAt; k++) {
      const seat = seatAt(k, S.teamCount);
      const picksLeft = S.rounds - Math.floor(k / S.teamCount);
      let p;
      if (seat === me) {
        const next = nextPickOf(me, k + 1, S);
        p = first || quickPick(rosters[me], taken, picksLeft, next == null ? 0 : next - k - 1, S);
        first = null;
      } else p = roomPick(order, taken, rosters[seat], picksLeft, r, S);
      if (!p) continue;
      taken[p.i] = 1;
      rosters[seat].push(p);
    }
  }

  function position(S, picks) {
    const taken = new Uint8Array(S.players.length);
    const rosters = Array.from({ length: S.teamCount }, () => []);
    picks.forEach((id, k) => {
      const p = id == null ? null : S.byId.get(id);
      if (!p) return;
      taken[p.i] = 1;
      rosters[seatAt(k, S.teamCount)].push(p);
    });
    return { taken, rosters };
  }

  // picks: player ids in draft order (null = a pick you skipped entering). me: your draft position, 0-based.
  // On your turn: { onClock: true, list: [{ p, score, behind, back }] }, best first; `behind` is points worse
  // than the best option and `back` the chance he's still there at your following pick.
  // Otherwise: { onClock: false, at, list: [{ p, there, take }] } for your next pick.
  function recommend(S, picks, me, { sims = 60, seed = 1 } = {}) {
    const k = picks.length;
    const { taken, rosters } = position(S, picks);
    const copy = () => [rosters.map((x) => [...x]), Uint8Array.from(taken)];
    const at = nextPickOf(me, k, S);
    const rooms = Array.from({ length: at == null ? 0 : sims }, (_, s) => ({ order: roomOrder(S, rng(seed + s * 7919)), seed: seed + s * 7919 + 1 }));
    if (at == null) return { onClock: false, at: null, list: [] };

    if (at !== k) {
      const there = new Float64Array(S.players.length), take = new Float64Array(S.players.length);
      const picksLeft = S.rounds - Math.floor(at / S.teamCount);
      const next = nextPickOf(me, at + 1, S);
      for (let s = 0; s < sims; s++) {
        const [ro, tk] = copy();
        playOut(S, k, me, ro, tk, rooms[s], null, at);
        for (let i = 0; i < tk.length; i++) if (!tk[i]) there[i]++;
        const p = quickPick(ro[me], tk, picksLeft, next == null ? 0 : next - at - 1, S);
        if (p) take[p.i]++;
      }
      const list = S.players.filter((p) => take[p.i]).map((p) => ({ p, there: there[p.i] / sims, take: take[p.i] / sims }));
      return { onClock: false, at, list: list.sort((a, b) => b.take - a.take) };
    }

    const last = S.total - 1 - [...Array(S.teamCount).keys()].find((i) => seatAt(S.total - 1 - i, S.teamCount) === me); // your final pick
    const picksLeft = S.rounds - Math.floor(k / S.teamCount);
    const ok = allowedFor(rosters[me], picksLeft, S);
    const cands = [];
    for (const pos of ok) {
      const n = pos === "RB" || pos === "WR" ? 4 : pos === "K" || pos === "D/ST" ? 1 : 2;
      cands.push(...S.byPos[pos].filter((p) => !taken[p.i]).slice(0, n));
    }
    // Chance each one lasts until your following pick, if you pass on him.
    const next = nextPickOf(me, k + 1, S);
    const back = new Float64Array(S.players.length);
    if (next != null) for (let s = 0; s < sims; s++) {
      const [ro, tk] = copy();
      playOut(S, k + 1, me, ro, tk, rooms[s], null, next);
      for (const p of cands) if (!tk[p.i]) back[p.i]++;
    }
    const list = cands.map((p) => {
      let sum = 0;
      for (let s = 0; s < sims; s++) { // the same simulated rooms for every candidate, so the comparison is fair
        const [ro, tk] = copy();
        playOut(S, k, me, ro, tk, rooms[s], p, last + 1);
        sum += rosterScore(ro[me], S);
      }
      return { p, score: sum / sims, back: next == null ? null : back[p.i] / sims };
    }).sort((a, b) => b.score - a.score);
    for (const c of list) c.behind = list[0].score - c.score;
    return { onClock: true, at: k, next, list };
  }

  const api = { setup, recommend, lineup, rosterScore, position, seatAt, nextPickOf, roomOrder, roomPick, rng, POSITIONS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.DraftEngine = api;
})(this);
