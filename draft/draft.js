// Draft Assistant page. Enter each pick as it happens; the engine (engine.js, run in worker.js) suggests yours.
// Each league's draft is saved in this browser, so a reload picks up where you left off.
const E = window.DraftEngine;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const INJ = { QUESTIONABLE: "Q", DOUBTFUL: "D", OUT: "O", INJURY_RESERVE: "IR", SUSPENSION: "SSPD", DAY_TO_DAY: "DTD" };
const SIMS = 50, SHOWN = 80;
const pct = (x) => (x > 0.97 ? "almost certain" : x < 0.03 ? "almost no chance" : `${Math.round(x * 100)}%`);

let B, lg, S, d; // board, league, engine setup, saved draft { seat, picks, mock }
let pos = "ALL", viewSeat = null, editing = null, advice = null, roomSeed = 1;

// ---------- the draft ----------
const saveKey = () => `draft:${B.season}:${lg.id}`;
const save = () => { try { localStorage.setItem(saveKey(), JSON.stringify(d)); } catch { /* private window: keep going unsaved */ } };
const n = () => lg.teams.length;
const seatName = (seat) => {
  const t = lg.order && lg.teams.find((x) => x.id === lg.order[seat]);
  return seat === d.seat ? "You" : t ? t.name : `Team ${seat + 1}`;
};
const over = () => d.picks.length >= S.total;
const onClock = () => E.seatAt(d.picks.length, n());
const myTurn = () => !over() && onClock() === d.seat;
const label = (k) => `${Math.floor(k / n()) + 1}.${String((k % n()) + 1).padStart(2, "0")}`;

function openLeague(id) {
  lg = B.leagues.find((l) => l.id === id) || B.leagues[0];
  S = E.setup(B.pools[lg.pool], { slots: lg.slots, teamCount: n() });
  let saved = null;
  try { localStorage.setItem("league", lg.id); saved = JSON.parse(localStorage.getItem(saveKey())); } catch { /* none */ }
  const mySeat = lg.order ? lg.order.indexOf(Number(lg.teamId)) : -1;
  d = saved || { seat: 0, picks: [], mock: B.practice };
  if (mySeat >= 0 && !d.picks.length) d.seat = mySeat;
  viewSeat = null; editing = null;
  roomSeed = Math.floor(Math.random() * 1e9);
  update();
}
function enter(id) { // id null = a player who isn't on the board
  if (editing != null) { d.picks[editing] = id; editing = null; }
  else if (!over()) d.picks.push(id);
  $("search").value = "";
  if (d.mock) simulateRoom();
  update();
}
function undo() {
  editing = null;
  d.picks.pop();
  if (d.mock) while (d.picks.length && !myTurn()) d.picks.pop(); // back to your own last pick
  update();
}
// Mock draft: the other teams pick until it's your turn.
function simulateRoom() {
  const r = E.rng(roomSeed + d.picks.length), order = E.roomOrder(S, E.rng(roomSeed));
  while (!over() && !myTurn()) {
    const k = d.picks.length, { taken, rosters } = E.position(S, d.picks);
    const p = E.roomPick(order, taken, rosters[onClock()], S.rounds - Math.floor(k / n()), r, S);
    d.picks.push(p ? p.id : null);
  }
}

// ---------- suggestions ----------
let worker = null, busy = false, again = false, asked = 0;
function ask() {
  advice = null;
  asked++;
  if (over() || editing != null) return;
  if (busy) { again = true; return; } // picks came in quickly: only work out the latest
  busy = true;
  if (!worker) {
    worker = new Worker("worker.js");
    worker.onmessage = ({ data }) => {
      busy = false;
      if (again) { again = false; ask(); return; }
      if (data.n === asked) { advice = data; renderClock(); }
    };
    worker.onerror = () => { busy = false; showError("Couldn't work out suggestions. Reload the page; your picks are saved."); };
  }
  worker.postMessage({ n: asked, key: `${lg.id}`, pool: B.pools[lg.pool], league: { slots: lg.slots, teamCount: n() }, picks: d.picks, seat: d.seat, sims: SIMS });
}

function why(c, taken, roster) {
  const { p } = c, out = [];
  const starts = E.lineup([...roster, p], S).start.includes(p);
  out.push(starts ? "Starts for you" : "Adds depth");
  const left = S.byPos[p.pos].filter((x) => x.tier === p.tier && !taken[x.i]).length;
  if (p.vor > 0 && p.pos !== "K" && p.pos !== "D/ST") out.push(left === 1 ? `last ${p.pos} in his tier` : `${left} ${p.pos}s left in his tier`);
  if (c.back != null) out.push(`${pct(c.back)} to still be there at ${label(advice.next)}`);
  if (starts && p.bye && roster.some((x) => x.pos === p.pos && x.bye === p.bye)) out.push(`same bye as your other ${p.pos}`);
  return out.join(" · ");
}

// ---------- rendering ----------
const showError = (m) => { $("error").textContent = m; $("error").hidden = false; };
const nameHtml = (p) => `<span class="pname">${esc(p.name)}</span>${p.inj ? `<span class="inj ${["QUESTIONABLE", "DAY_TO_DAY"].includes(p.inj) ? "q" : ""}">${esc(INJ[p.inj] || p.inj)}</span>` : ""}`;
const meta = (p) => `${esc(p.pos)}${p.posRank} · ${esc(p.team)}${p.bye ? ` · bye ${p.bye}` : ""}`;
const pickBtn = (p) => `<button class="pick ${editing == null && myTurn() ? "go" : ""}" data-pick="${p.id}" aria-label="${pickWord()} ${esc(p.name)}">${pickWord()}</button>`;
const pickWord = () => (editing != null ? "Choose" : myTurn() ? "Draft" : "Taken");

function update() {
  save();
  ask();
  renderSetup(); renderClock(); renderPlayers(); renderRoster(); renderLog();
}

function renderSetup() {
  $("leagues").innerHTML = B.leagues.length > 1 ? B.leagues.map((l) => `<button data-league="${esc(l.id)}" class="${l === lg ? "on" : ""}">${esc(l.name)}</button>`).join("") : "";
  $("sub").textContent = `${lg.name} · ${n()} teams · ${S.rounds} rounds · snake`;
  $("setup").innerHTML = `<label>Your draft position <select id="seat">${lg.teams.map((_, i) => `<option value="${i}" ${i === d.seat ? "selected" : ""}>${i + 1}</option>`).join("")}</select></label>
    <label><input type="checkbox" id="mock" ${d.mock ? "checked" : ""}> Mock draft (the other teams pick on their own)</label>
    ${d.picks.length ? `<button class="ghost" id="reset">Start over</button>` : ""}`;
}

function renderClock() {
  const box = $("clock"), k = d.picks.length;
  box.classList.toggle("mine", myTurn() && editing == null);
  const undoBtn = k ? `<button class="ghost" id="undo">Undo ${d.mock ? "my last pick" : "last pick"}</button>` : "";
  if (editing != null) {
    box.innerHTML = `<h2>Change pick ${label(editing)}</h2><p class="info">Find who ${esc(seatName(E.seatAt(editing, n())))} really took and tap Choose.</p>
      <div class="actions"><button class="ghost" id="skip">Not listed</button><button class="ghost" id="cancel">Cancel</button></div>`;
    return;
  }
  if (over()) { box.innerHTML = `<h2>Draft complete</h2><p class="info">Your full roster is under Roster.</p><div class="actions">${undoBtn}</div>`; return; }
  const { taken, rosters } = E.position(S, d.picks);
  const mine = rosters[d.seat], at = E.nextPickOf(d.seat, k, S);
  const wait = at == null ? null : at - k;
  const title = myTurn() ? "Your pick" : `${esc(seatName(onClock()))} ${onClock() === d.seat ? "are" : "is"} picking`;
  const small = `Pick ${label(k)}, ${k + 1} overall${myTurn() ? "" : at == null ? " · you're done picking" : ` · you pick in ${wait}`}`;
  let body = "";
  if (advice) {
    const list = advice.list.map((c) => ({ ...c, p: S.byId.get(c.id) }));
    if (advice.onClock) body = list.slice(0, 5).map((c, i) => `<div class="sug ${i ? "" : "best"}"><div>${nameHtml(c.p)} <span class="cost">${i ? (c.behind < 1 ? "about even" : `${c.behind.toFixed(0)} points behind`) : "best pick"}</span></div>
        <div class="why">${meta(c.p)} · ${why(c, taken, mine)}</div>${pickBtn(c.p)}</div>`).join("");
    else if (list.length) body = `<h3>Likely best at your pick, ${label(advice.at)}</h3>` + list.slice(0, 4).map((c) => `<div class="sug"><div>${nameHtml(c.p)}</div><div class="why">${meta(c.p)} · ${pct(c.there)} to still be there</div>${pickBtn(c.p)}</div>`).join("");
  } else if (at != null) body = `<p class="info">Working out your best options…</p>`;
  const sim = d.mock && !myTurn() ? `<button class="pick go" id="sim">${k ? "Continue the mock draft" : "Start the mock draft"}</button>` : "";
  box.innerHTML = `<h2>${title}<small>${small}</small></h2>${body}
    <div class="actions">${sim}${undoBtn}${d.mock ? "" : `<button class="ghost" id="skip">Player not listed</button>`}</div>`;
}

function renderPlayers() {
  const tabs = ["ALL", ...E.POSITIONS];
  $("pos").innerHTML = tabs.map((t) => `<button data-pos="${t}" class="${t === pos ? "on" : ""}">${t === "ALL" ? "All" : t}</button>`).join("");
  const { taken } = E.position(S, d.picks);
  const q = $("search").value.trim().toLowerCase();
  const list = (pos === "ALL" ? S.players : S.byPos[pos])
    .filter((p) => !taken[p.i] && (!q || p.name.toLowerCase().includes(q) || p.team.toLowerCase() === q)).slice(0, SHOWN);
  let last = null;
  $("players").innerHTML = list.length ? `<table><tr><th class="l">Player</th><th>Value</th><th class="sm-hide">Proj</th><th>Rank</th><th></th></tr>${list.map((p) => {
    const cut = pos !== "ALL" && last && p.tier !== last; last = p.tier;
    return `<tr class="${cut ? "tier" : ""}"><td class="l pl">${nameHtml(p)}<span class="pmeta">${meta(p)} · tier ${p.tier}</span></td><td class="big">${Math.round(p.vor)}</td><td class="sm-hide">${Math.round(p.proj)}</td><td>${p.order}</td><td>${pickBtn(p)}</td></tr>`;
  }).join("")}</table>` : `<p class="info">No available player matches. If someone drafted a player who isn't here, use "Player not listed".</p>`;
}

function renderRoster() {
  const seat = viewSeat ?? d.seat;
  const roster = E.position(S, d.picks).rosters[seat];
  const { start, bench } = E.lineup(roster, S);
  const left = [...start];
  const row = (slot, p) => `<div class="slotrow"><span class="slot">${esc(slot)}</span><span class="who">${p ? `${esc(p.name)} <span class="pmeta">${meta(p)}</span>` : `<span class="dim">Empty</span>`}</span></div>`;
  const rows = S.starters.map((allowed) => {
    const i = left.findIndex((p) => allowed.includes(p.pos));
    return row(allowed.length === 1 ? allowed[0] : allowed.includes("QB") ? "OP" : allowed.length === 3 ? "FLEX" : allowed.join("/"), i < 0 ? null : left.splice(i, 1)[0]);
  });
  $("roster").innerHTML = `<h2>Roster <select id="team" aria-label="Team to show">${lg.teams.map((_, i) => `<option value="${i}" ${i === seat ? "selected" : ""}>${esc(seatName(i))}</option>`).join("")}</select></h2>
    ${rows.join("")}${bench.length ? `<h3>Bench</h3>${bench.map((p) => row(p.pos, p)).join("")}` : ""}`;
}

function renderLog() {
  $("log").innerHTML = `<h2>Picks</h2>${d.picks.length ? `<div class="list">${d.picks.map((id, k) => {
    const p = S.byId.get(id), seat = E.seatAt(k, n());
    return `<div class="logrow ${seat === d.seat ? "mine" : ""}"><span class="no">${label(k)}</span><span class="who">${p ? esc(p.name) : `<span class="dim">Not listed</span>`}<span class="pmeta">${p ? `${esc(p.pos)} · ` : ""}${esc(seatName(seat))}</span></span><button class="link" data-edit="${k}" aria-label="Change pick ${label(k)}">Change</button></div>`;
  }).reverse().join("")}</div>` : `<p class="info">No picks yet.</p>`}`;
}

// ---------- events ----------
document.addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t || !S) return;
  if (t.dataset.pick) enter(Number(t.dataset.pick));
  else if (t.dataset.pos) { pos = t.dataset.pos; renderPlayers(); }
  else if (t.dataset.league) openLeague(t.dataset.league);
  else if (t.dataset.edit) { editing = Number(t.dataset.edit); update(); $("clock").scrollIntoView({ block: "nearest" }); }
  else if (t.id === "undo") undo();
  else if (t.id === "skip") enter(null);
  else if (t.id === "cancel") { editing = null; update(); }
  else if (t.id === "sim") { simulateRoom(); update(); }
  else if (t.id === "reset") {
    if (t.dataset.sure) { d.picks = []; editing = null; roomSeed = Math.floor(Math.random() * 1e9); update(); }
    else { t.dataset.sure = 1; t.textContent = "Clear every pick?"; }
  }
});
document.addEventListener("change", (e) => {
  if (e.target.id === "seat") { d.seat = Number(e.target.value); viewSeat = null; update(); }
  else if (e.target.id === "mock") { d.mock = e.target.checked; update(); }
  else if (e.target.id === "team") { viewSeat = Number(e.target.value); renderRoster(); }
});
$("search").addEventListener("input", renderPlayers);

(async () => {
  try {
    const r = await fetch(`data/board.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    B = await r.json();
  } catch (e) { showError(`Couldn't load the player board (${e.message}).`); $("sub").textContent = ""; return; }
  if (B.practice) {
    $("practice").hidden = false;
    $("practice").textContent = `Practice board: these are the ${B.season} preseason rankings and projections. The board switches to the new season once ESPN publishes its projections.`;
  }
  $("foot").textContent = `ESPN projections and draft ranks${B.practice ? "" : `, updated ${new Date(B.generated).toLocaleDateString([], { month: "short", day: "numeric" })}`}. Suggestions come from ${SIMS} simulated drafts per option.`;
  let want = new URLSearchParams(location.search).get("league");
  try { want ||= localStorage.getItem("league"); } catch { /* none */ }
  openLeague(want);
  if (lg.draftType && lg.draftType !== "SNAKE") showError(`${lg.name} is set to a ${lg.draftType.toLowerCase()} draft on ESPN. This page only follows snake drafts.`);
})();
