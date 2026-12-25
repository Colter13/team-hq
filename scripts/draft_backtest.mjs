// Checks the draft assistant on a past season: it drafts from the preseason board against simulated
// opponents, then rosters are scored with the points players really scored that year.
// It's compared with drafting from the same seat straight down ESPN's list (filling positions as needed).
//
// Use 2025 (or later finished seasons): ESPN's 2024 draft positions include drafts held during that season, so
// the simulated room would already know who got hurt or broke out.
//
//   python3 scripts/draft_board.py --season 2025 --actual --out /tmp/2025.json
//   node scripts/draft_backtest.mjs /tmp/2025.json [teams=12] [drafts per seat=2] [sims=40]
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const E = createRequire(import.meta.url)("../draft/engine.js");

const [file, teams = "12", reps = "2", sims = "40"] = process.argv.slice(2);
const board = JSON.parse(readFileSync(file, "utf8"));
const lg = board.leagues[0];
const n = Number(teams);
const S = E.setup(board.pools[lg.pool], { slots: lg.slots, teamCount: n });

// Season points of the best lineup, by what players really scored.
function actual(roster) {
  const left = [...roster].sort((a, b) => b.actual - a.actual);
  let sum = 0;
  for (const allowed of S.starters) {
    const i = left.findIndex((p) => allowed.includes(p.pos));
    if (i >= 0) sum += left.splice(i, 1)[0].actual;
  }
  return sum;
}

function draft(me, seed, smart) {
  const r = E.rng(seed), order = E.roomOrder(S, r), picks = [];
  for (let k = 0; k < S.total; k++) {
    const seat = E.seatAt(k, n), { taken, rosters } = E.position(S, picks);
    const left = S.rounds - Math.floor(k / n);
    const p = seat === me && smart ? E.recommend(S, picks, me, { sims: Number(sims), seed: seed + 99 }).list[0].p
      : E.roomPick(seat === me ? S.players.map((_, i) => i) : order, taken, rosters[seat], left, r, S);
    picks.push(p.id);
  }
  const { rosters } = E.position(S, picks);
  const pts = rosters.map(actual);
  const line = E.lineup(rosters[me], S);
  if (line.open.length) throw new Error(`Seat ${me + 1} finished without a full lineup`);
  return { proj: line.start.reduce((s, p) => s + p.val, 0), pts: pts[me], place: 1 + pts.filter((x) => x > pts[me]).length, roster: rosters[me] };
}

const avg = (a, f) => a.reduce((s, x) => s + f(x), 0) / a.length;
const res = { assistant: [], "ESPN order": [] };
for (let seat = 0; seat < n; seat++) for (let i = 0; i < Number(reps); i++) {
  const seed = 1000 * (seat + 1) + i;
  res.assistant.push(draft(seat, seed, true));
  res["ESPN order"].push(draft(seat, seed, false));
}
console.log(`${board.season}, ${n} teams, ${res.assistant.length} drafts each`);
for (const [k, v] of Object.entries(res)) console.log(`  ${k.padEnd(11)} projected ${avg(v, (x) => x.proj).toFixed(0)}  actual ${avg(v, (x) => x.pts).toFixed(0)}  average finish ${avg(v, (x) => x.place).toFixed(1)}`);
const d = res.assistant.map((x, i) => x.pts - res["ESPN order"][i].pts);
console.log(`  assistant scored more in ${d.filter((x) => x > 0).length} of ${d.length}`);
if (process.env.SHOW) for (const x of res.assistant.slice(0, 3)) console.log("  " + x.roster.map((p) => `${p.pos} ${p.name}`).join(", "));
