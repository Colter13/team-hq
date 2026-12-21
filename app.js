// Team HQ: start/sit and waivers for your ESPN team, using FantasyPros projections and ranks.
// All data comes through server.py: /api/espn/* (with your cookies) and /api/fp/<page>.
// Two views ("lenses"): this week and rest of season.

const POS = { 1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "D/ST" };
const SLOT = { 0: "QB", 2: "RB", 3: "RB/WR", 4: "WR", 5: "WR/TE", 6: "TE", 7: "OP", 16: "D/ST", 17: "K", 23: "FLEX", 20: "Bench", 21: "IR" };
const SLOT_ORDER = [0, 2, 4, 6, 3, 5, 23, 7, 16, 17, 20, 21];
const WAIVER_TABS = ["QB", "RB", "WR", "TE", "FLEX", "K", "D/ST"];
const FLEX = new Set(["RB", "WR", "TE"]);
const FP_TEAM = { WSH: "WAS", JAX: "JAC" }; // ESPN abbreviation -> FantasyPros abbreviation
const INJ_SHORT = { QUESTIONABLE: "Q", DOUBTFUL: "D", OUT: "O", INJURY_RESERVE: "IR", SUSPENSION: "SSPD", DAY_TO_DAY: "DTD" };
const MAX_AVAILABLE = 10; // free agents shown per position

const state = { view: "lineup", pos: "QB", lens: "week", league: new URLSearchParams(location.search).get("league") || localStorage.getItem("league") };
let LEAGUES = null; // [{id, name, teamId}] from /api/leagues
let D = null;

// ---------- helpers ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const f1 = (n) => (n == null || Number.isNaN(n) ? "–" : Number(n).toFixed(1));
const norm = (name) => String(name).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, "").replace(/[^a-z]/g, "");
const kickoff = (ts) => new Date(ts).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
const rankNum = (r) => Number(String(r || "").replace(/\D/g, "")) || 9999;

// Hosted mode (GitHub Pages): window.SNAPSHOT names a JSON file holding every response the app needs,
// captured by scripts/team_snapshot.py. Locally, requests go to server.py.
let SNAP = null;
if (window.SNAPSHOT && $("refresh")) $("refresh").hidden = true; // hosted: data only changes when the workflow runs
async function snapshotGet(url) {
  SNAP ||= fetch(`${window.SNAPSHOT}?t=${Date.now()}`, { cache: "no-store" }).then((r) => {
    if (!r.ok) throw new Error(`Couldn't load the data snapshot (HTTP ${r.status}).`);
    return r.json();
  });
  const snap = await SNAP;
  if (!(url in snap.data)) throw new Error(`${url} isn't in the data snapshot.`);
  const v = snap.data[url];
  if (v && v.error && url.startsWith("/api/espn")) throw new Error(`ESPN: ${v.error}`);
  return v;
}

async function getJSON(url, filter) {
  if (window.SNAPSHOT) return snapshotGet(url);
  const r = await fetch(url, filter ? { headers: { "X-Fantasy-Filter": JSON.stringify(filter) } } : undefined);
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`${url} returned HTTP ${r.status}: ${text.slice(0, 160)}`); }
  if (!r.ok) {
    if (r.status === 401) throw new Error("ESPN says you're not signed in (HTTP 401). Your espn_s2 / swid cookies in config.json have probably expired; copy fresh ones from espn.com.");
    throw new Error(`${url}: HTTP ${r.status} ${j.error || JSON.stringify(j).slice(0, 160)}`);
  }
  return j;
}
const espn = (q, filter) => getJSON(`/api/espn/league/${state.league}?${q}`, filter);
// FantasyPros pages are large and occasionally time out; try each one twice.
const fpGet = (page, week) => {
  const url = `/api/fp/${page}${week ? `?week=${week}` : ""}`;
  return getJSON(url).catch(() => getJSON(url)).catch((e) => ({ error: e.message, page }));
};

// FantasyPros index: name+team -> ranking row
const keysFor = (p) => (p.player_position_id === "DST" ? [`dst|${p.player_team_id}`]
  : [`${norm(p.player_name)}|${p.player_team_id}`, norm(p.player_name)]);
function fpIndex(pages) {
  const map = new Map();
  for (const d of pages) if (!d.error) for (const p of d.players || []) for (const k of keysFor(p)) if (!map.has(k)) map.set(k, p);
  return map;
}
function fpFind(map, pl) {
  const team = FP_TEAM[pl.team] || pl.team;
  if (pl.pos === "D/ST") return map.get(`dst|${team}`);
  return map.get(`${norm(pl.name)}|${team}`) || map.get(norm(pl.name));
}
// Points the player has actually scored this week (ESPN's live/final stats for the scoring period).
const espnActual = (p, season, sp) => (p.stats || []).find((s) => s.seasonId === season && s.scoringPeriodId === sp && s.statSourceId === 0 && s.statSplitTypeId === 1)?.appliedTotal ?? null;

// ---------- loading ----------
async function load() {
  $("error").hidden = true;
  $("sub").textContent = "Loading your team…";
  const cfg = await getJSON("/api/config");
  LEAGUES ||= await getJSON("/api/leagues").catch(() => [{ id: String(cfg.leagueId), name: null, teamId: null }]);
  if (!LEAGUES.some((l) => l.id === state.league)) state.league = LEAGUES[0].id;
  localStorage.setItem("league", state.league);
  const league = LEAGUES.find((l) => l.id === state.league);
  renderLeagues();
  const base = await espn("view=mSettings&view=mStatus&view=mTeam");
  const season = base.seasonId;
  const sp = base.scoringPeriodId;
  const recPts = base.settings.scoringSettings.scoringItems.find((s) => s.statId === 53)?.points ?? 0;
  const pre = recPts >= 1 ? "ppr-" : recPts >= 0.5 ? "half-point-ppr-" : "";
  const scoringName = recPts >= 1 ? "PPR" : recPts >= 0.5 ? "Half PPR" : "Standard";
  const slotCounts = base.settings.rosterSettings.lineupSlotCounts;

  const urlTeam = Number(new URLSearchParams(location.search).get("team"));
  const configTeam = state.league === String(cfg.leagueId) ? Number(cfg.teamId) : null;
  const myTeam = base.teams.find((t) => t.id === urlTeam) || base.teams.find((t) => t.id === configTeam)
    || base.teams.find((t) => league?.teamId != null && t.id === Number(league.teamId))
    || base.teams.find((t) => t.primaryOwner === cfg.swid || (t.owners || []).includes(cfg.swid));
  if (!myTeam) throw new Error("Couldn't find your team in this league. Check that swid in config.json is yours.");

  const projStats = { value: 1, additionalValue: [`11${season}${sp}`, `10${season}`, `01${season}${sp}`] };
  const faFilter = { players: {
    filterStatus: { value: ["FREEAGENT", "WAIVERS"] }, // free agents, plus players on waivers (waiver list only)
    filterSlotIds: { value: [0, 2, 4, 6, 16, 17] },
    sortPercOwned: { sortPriority: 1, sortAsc: false },
    limit: 300,
    filterStatsForTopScoringPeriodIds: projStats,
  } };
  const weekPages = ["qb", `${pre}rb`, `${pre}wr`, `${pre}te`, "k", "dst"];
  const rosPages = ["ros-qb", `ros-${pre}rb`, `ros-${pre}wr`, `ros-${pre}te`, "ros-k", "ros-dst"];

  const [lg, game, board, fa, fpWeek, fpWeekFlex, fpRos, fpRosFlex] = await Promise.all([
    espn(`view=mRoster&scoringPeriodId=${sp}`),
    getJSON("/api/espn/game?view=proTeamSchedules_wl"),
    getJSON(`/api/nfl/scoreboard?week=${sp}`).catch(() => null), // game states (live / final); optional
    espn(`view=kona_player_info&scoringPeriodId=${sp}`, faFilter),
    Promise.all(weekPages.map((p) => fpGet(p))),
    fpGet(`${pre}flex`),
    Promise.all(rosPages.map((p) => fpGet(p))),
    fpGet(`ros-${pre}flex`),
  ]);

  const lgTeam = lg.teams.find((t) => t.id === myTeam.id);

  // NFL games by week
  const pro = {};
  for (const t of game.settings.proTeams) {
    const games = {};
    for (const w of [sp]) {
      const g = t.proGamesByScoringPeriod?.[w]?.[0];
      games[w] = g ? { date: g.date, home: g.homeProTeamId === t.id, oppId: g.homeProTeamId === t.id ? g.awayProTeamId : g.homeProTeamId } : null;
    }
    pro[t.id] = { abbr: t.abbrev.toUpperCase(), games, state: board?.teams?.[String(t.id)] || null };
  }

  const idx = {
    week: { pos: fpIndex(fpWeek), flex: fpIndex([fpWeekFlex]) },
    ros: { pos: fpIndex(fpRos), flex: fpIndex([fpRosFlex]) },
  };

  const now = Date.now();
  function mkPlayer(p, extra) {
    const proTeam = pro[p.proTeamId] || { abbr: "FA", games: {} };
    const pl = {
      id: p.id, name: p.fullName, pos: POS[p.defaultPositionId] || "?", team: proTeam.abbr,
      injury: p.injuryStatus && !["ACTIVE", "NORMAL"].includes(p.injuryStatus) ? p.injuryStatus : null, ...extra,
    };
    const gameInfo = (w) => {
      const g = proTeam.games[w];
      if (!g) return { game: null, opp: "BYE", locked: false };
      const locked = g.date <= now;
      // In progress until ESPN's scoreboard calls it final (a game that kicked off after the snapshot still reads "pre");
      // without the scoreboard, guess from kickoff (games run about 3.5 hours).
      const live = locked && (proTeam.state ? proTeam.state !== "post" : now - g.date < 3.5 * 3600e3);
      return { game: g, opp: `${g.home ? "vs" : "@"} ${pro[g.oppId]?.abbr || "?"}`, locked, live };
    };
    const fromFp = (ix) => {
      const fp = fpFind(ix.pos, pl);
      const flex = FLEX.has(pl.pos) ? fpFind(ix.flex, pl) : null;
      const raw = fp ? fp.r2p_pts ?? fp.fantasy_pts : null;
      return { fpProj: raw != null ? Number(raw) : null, posRank: fp?.pos_rank || null, flexRank: flex?.rank_ecr ?? null };
    };
    // This week
    {
      // FantasyPros projections only: a player FantasyPros doesn't project counts as 0.
      const gi = gameInfo(sp), f = fromFp(idx.week), a = espnActual(p, season, sp);
      pl.week = { ...gi, ...f, proj: !gi.game ? 0 : f.fpProj ?? 0, noProj: !!gi.game && f.fpProj == null,
        actual: gi.locked ? a ?? 0 : a }; // actual points scored; null until his game starts
    }
    // Rest of season
    {
      const f = fromFp(idx.ros);
      pl.ros = { game: null, opp: null, locked: false, ...f, proj: f.fpProj ?? 0, noProj: f.fpProj == null };
    }
    return pl;
  }

  const mine = lgTeam.roster.entries.map((e) => {
    const p = e.playerPoolEntry.player;
    return mkPlayer(p, { slotId: e.lineupSlotId, mine: true });
  });
  // Every team's roster, for the Rankings tab.
  const memberName = (id) => { const m = (base.members || []).find((x) => x.id === id); return m ? `${m.firstName || ""} ${m.lastName || ""}`.trim() : ""; };
  const teams = lg.teams.map((t) => {
    const info = base.teams.find((b) => b.id === t.id) || {};
    return {
      id: t.id, name: info.name || `Team ${t.id}`, owner: memberName(info.primaryOwner), rec: info.record?.overall, mine: t.id === myTeam.id,
      players: t.id === myTeam.id ? mine : t.roster.entries.map((e) => mkPlayer(e.playerPoolEntry.player, { slotId: e.lineupSlotId, mine: false })),
    };
  });
  const rostered = new Set(lg.teams.flatMap((t) => t.roster.entries.map((e) => e.playerId)));
  // ESPN moves a free agent to waivers once his game this week starts. Those players can still be claimed,
  // so they show in the waiver list and recommended moves, marked as waiver claims.
  const pool = fa.players.filter((x) => !rostered.has(x.id)).map((x) => {
    const p = mkPlayer(x.player, { mine: false });
    p.onWaivers = x.status ? x.status === "WAIVERS" : p.week.locked;
    return p;
  });
  const available = pool; // free agents and players on waivers

  const owner = (base.members || []).find((m) => m.id === myTeam.primaryOwner);
  const fpErrors = [...fpWeek, fpWeekFlex, ...fpRos, fpRosFlex].filter((r) => r.error);
  league.name ||= base.settings.name;
  renderLeagues();
  D = { leagueName: base.settings.name, teams, sp, weeksLeft: Math.max(1, (base.status?.finalScoringPeriod || sp) - sp + 1), scoringName, slotCounts, mine, available, fpErrors, fpUpdated: fpWeek.find((d) => !d.error)?.last_updated_ts,
    loadedAt: SNAP ? new Date((await SNAP).generated) : new Date(), teamName: myTeam.name, owner: owner ? `${owner.firstName} ${owner.lastName}` : "" };
  render();
}

// ---------- rendering ----------
function renderLeagues() {
  $("leagues").innerHTML = LEAGUES && LEAGUES.length > 1
    ? LEAGUES.map((l) => `<button data-league="${esc(l.id)}" class="${l.id === state.league ? "on" : ""}">${esc(l.name || `League ${l.id}`)}</button>`).join("")
    : "";
}
// Your players are highlighted; the ones who should start this week get a stronger green highlight.
const rowClass = (p) => (!p.mine ? "" : D.startIds.has(p.id) ? "mine start" : "mine");
const startLegend = `<div class="legend"><span class="key start"></span> should start this week (your best lineup by projection) <span class="key mine"></span> your other players</div>`;
const lensLabel = (l) => (l === "week" ? `Week ${D.sp}` : "Rest of season");
const L = (p) => p[state.lens];

function playerCell(p, showPos, showOwner) {
  const v = L(p);
  const inj = p.injury ? `<span class="inj ${["QUESTIONABLE", "DAY_TO_DAY"].includes(p.injury) ? "q" : ""}">${INJ_SHORT[p.injury] || esc(p.injury)}</span>` : "";
  const when = state.lens === "ros" ? "" : !v.game ? " · BYE" : ` · ${esc(v.opp)} · ${v.live ? "in progress" : v.locked ? "final" : kickoff(v.game.date)}`;
  const owner = showOwner && p.onWaivers ? ` · <b title="Claim him through waivers">Waivers</b>` : "";
  return `<td class="l pl"><span class="pname">${esc(p.name)}</span>${inj}<span class="pmeta">${showPos ? `${esc(p.pos)} · ` : ""}${esc(p.team)}${when}${owner}</span></td>`;
}
const projCell = (p) => {
  const v = L(p);
  return `<td class="big">${v.noProj ? `<span class="dim" title="No FantasyPros projection; counted as 0">–</span>` : f1(v.proj)}</td>`;
};
// This week's actual points, next to the projection (week view only).
const actualCell = (p) => (state.lens === "ros" ? "" : `<td class="big">${p.week.actual == null ? `<span class="dim">–</span>` : `${p.week.live ? LIVE : ""}${f1(p.week.actual)}`}</td>`);
const LIVE = `<span class="live" title="Game in progress: points so far"></span>`;
const actualHead = () => (state.lens === "ros" ? "" : `<th title="Points actually scored this week (ESPN), once his game has started">Scored</th>`);
const rankCell = (p) => `<td>${L(p).posRank ? esc(L(p).posRank) : `<span class="dim">–</span>`}</td>`;
const flexCell = (p) => `<td>${FLEX.has(p.pos) ? (L(p).flexRank ? `FLEX${L(p).flexRank}` : `<span class="dim">–</span>`) : ""}</td>`;
const projHead = () => (state.lens === "ros" ? `<th title="FantasyPros projected points for the rest of the season">ROS pts</th>` : `<th>Wk ${D.sp} proj</th>`);

function lensInfo() {
  if (state.lens === "ros") return `<p class="info">FantasyPros rest-of-season consensus ranks and projected points.</p>`;
  return "";
}

function render() {
  $("title").textContent = D.teamName;
  $("sub").textContent = `${D.leagueName} · ${D.owner} · NFL week ${D.sp} · ${D.scoringName}${SNAP ? ` · data from ${kickoff(D.loadedAt)}` : ""}`;
  const lenses = ["week", "ros"];
  $("lens").innerHTML = lenses.map((l) => `<button data-lens="${l}" class="${state.lens === l ? "on" : ""}">${lensLabel(l)}</button>`).join("");
  // Players in your best lineup this week, by projection.
  D.startIds = optimize(D.mine.filter((p) => p.slotId !== 21)).ids;
  renderLineup();
  renderWaivers();
  renderMoves();
  renderRankings();
  const fpNote = D.fpErrors.length
    ? `FantasyPros couldn't be reached for ${D.fpErrors.map((e) => e.page).join(", ")}; players there count as 0 until it's back.`
    : `FantasyPros rankings${D.fpUpdated ? ` updated ${kickoff(D.fpUpdated * 1000)}` : ""}.`;
  if (D.fpErrors.length) { $("error").textContent = fpNote; $("error").hidden = false; }
  $("foot").textContent = `${fpNote} – = no FantasyPros projection (counted as 0). ${SNAP ? "Data from" : "Loaded"} ${SNAP ? kickoff(D.loadedAt) : D.loadedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
  showView();
}

// Drop candidates: at each position, keep your best player (top 3 at RB and WR) by FantasyPros
// rest-of-season rank; of the rest, only the worst one is marked.
const KEEP_COUNT = { RB: 3, WR: 3 };
function dropIds() {
  const ids = new Set();
  for (const pos of new Set(D.mine.map((p) => p.pos))) {
    const list = D.mine.filter((p) => p.pos === pos && p.slotId !== 21)
      .sort((a, b) => rankNum(a.ros.posRank) - rankNum(b.ros.posRank) || b.ros.proj - a.ros.proj);
    if (list.length > (KEEP_COUNT[pos] || 1)) ids.add(list[list.length - 1].id);
  }
  return ids;
}

function renderLineup() {
  const drops = dropIds();
  const rows = [...D.mine].sort((a, b) => SLOT_ORDER.indexOf(a.slotId) - SLOT_ORDER.indexOf(b.slotId) || L(b).proj - L(a).proj);
  let last = null;
  const body = rows.map((p) => {
    const group = p.slotId === 21 ? "IR" : p.slotId === 20 ? "Bench" : "Starters";
    const sep = last && group !== last ? `<tr><td colspan="${state.lens === "ros" ? 6 : 7}" class="l"><h3>${group}</h3></td></tr>` : "";
    last = group;
    return `${sep}<tr class="${rowClass(p)}"><td class="l slot">${p.slotId === 20 || p.slotId === 21 ? esc(p.pos) : SLOT[p.slotId] || ""}</td>${playerCell(p)}<td class="lockcol">${drops.has(p.id) ? `<span class="downarrow" title="Your weakest ${esc(p.pos)} rest of season">✂️</span>` : ""}</td>${actualCell(p)}${projCell(p)}${rankCell(p)}${flexCell(p)}</tr>`;
  }).join("");
  const counts = ["QB", "RB", "WR", "TE", "K", "D/ST"].map((pos) => [pos, D.mine.filter((p) => p.pos === pos).length]);
  const countChips = `<div class="poscount">${counts.map(([pos, n]) => `<span class="${n ? "" : "zero"}"><b>${n}</b>${pos}</span>`).join("")}</div>`;
  $("view-lineup").innerHTML = `${lensInfo()}${countChips}<div class="table-wrap"><table>
    <tr><th class="l">Slot</th><th class="l">Player</th><th class="lockcol"></th>${actualHead()}${projHead()}<th>Pos rank</th><th>Flex rank</th></tr>${body}</table></div>${startLegend}
    ${state.lens === "ros" ? "" : `<div class="legend"><b>${f1(starterPts(D.mine))}</b> points scored by your starters so far this week${liveCount(D.mine) ? `, with ${liveCount(D.mine)} still playing` : ""}. ${LIVE}= game in progress, so the points aren't final. "Scored" is what each player has actually scored (ESPN); "Wk ${D.sp} proj" is his projection.</div>`}
    <div class="legend"><span class="downarrow">✂️</span> = your weakest player at the position by FantasyPros rest-of-season rank, among those outside your top one (top 3 at RB and WR).</div>`;
}

function renderWaivers() {
  const tab = state.pos;
  const isFlex = tab === "FLEX";
  const match = (p) => (isFlex ? FLEX.has(p.pos) : p.pos === tab);
  const order = (a, b) => L(b).proj - L(a).proj || rankNum(isFlex ? L(a).flexRank : L(a).posRank) - rankNum(isFlex ? L(b).flexRank : L(b).posRank);
  const mine = D.mine.filter(match); // includes players in your IR slot
  const ros = state.lens === "ros";
  // This week: only players who could still play for you this week (game not started yet). Once the
  // new week starts on Tuesday, that's everyone with a game.
  const avail = D.available.filter((p) => match(p) && (ros || (p.week.game && !p.week.locked))).sort(order).slice(0, MAX_AVAILABLE);
  const rows = [...mine, ...avail].sort(order);
  const showFlex = isFlex || FLEX.has(tab);
  const body = rows.map((p) => `<tr class="${rowClass(p)}">${playerCell(p, isFlex, true)}${actualCell(p)}${projCell(p)}${rankCell(p)}${showFlex ? flexCell(p) : ""}</tr>`).join("");
  $("view-waivers").innerHTML = `${lensInfo()}<div class="chips">${WAIVER_TABS.map((p) => `<button data-pos="${p}" class="${p === tab ? "on" : ""}">${p}</button>`).join("")}</div>
    <div class="table-wrap"><table><tr><th class="l">Player</th>${actualHead()}${projHead()}<th>Pos rank</th>${showFlex ? "<th>Flex rank</th>" : ""}</tr>${body}</table></div>
    ${startLegend}<div class="legend">Your ${isFlex ? "RBs, WRs and TEs" : `${esc(tab)}s`} (highlighted) plus the top ${MAX_AVAILABLE} players you can pick up${ros ? "" : " whose game this week hasn't started"}, including ones on waivers (marked; a free agent goes on waivers once his game this week starts), by projected points.</div>`;
}

// ---------- recommended moves ----------
const SLOT_POS = { 0: ["QB"], 2: ["RB"], 3: ["RB", "WR"], 4: ["WR"], 5: ["WR", "TE"], 6: ["TE"], 7: ["QB", "RB", "WR", "TE"], 16: ["D/ST"], 17: ["K"], 23: ["RB", "WR", "TE"] };
const LINEUP_SLOTS = [0, 2, 4, 6, 16, 17, 3, 5, 23, 7]; // flexible slots last
const isStarter = (p) => p.slotId !== 20 && p.slotId !== 21;
// Actual points scored this week by the players in a team's starting slots on ESPN.
const liveCount = (players) => players.filter((p) => p.slotId != null && isStarter(p) && p.week.live).length;
const starterPts = (players) => players.filter((p) => p.slotId != null && isStarter(p)).reduce((a, p) => a + (p.week.actual || 0), 0);

// Best lineup for this week by projection. Starters whose games have started stay put;
// players whose games have started can't be moved in.
// key "week" (default) uses this week's projections and respects started games; "ros" ranks by rest of season.
function optimize(players, key = "week") {
  const left = Object.fromEntries(LINEUP_SLOTS.map((s) => [s, D.slotCounts[s] || 0]));
  const lineup = [];
  const locked = (p) => key === "week" && p.week.locked;
  for (const p of players) if (locked(p) && isStarter(p) && left[p.slotId] > 0) { left[p.slotId]--; lineup.push(p); }
  const used = new Set(lineup.map((p) => p.id));
  const pool = players.filter((p) => !used.has(p.id) && !locked(p) && p.slotId !== 21).sort((a, b) => b[key].proj - a[key].proj);
  for (const s of LINEUP_SLOTS) {
    while (left[s] > 0) {
      const p = pool.find((x) => !used.has(x.id) && SLOT_POS[s].includes(x.pos));
      if (!p) break;
      used.add(p.id); left[s]--; lineup.push(p);
    }
  }
  return { ids: new Set(lineup.map((p) => p.id)), total: lineup.reduce((a, p) => a + p[key].proj, 0) };
}

function computeMoves() {
  const mine = D.mine.filter((p) => p.slotId !== 21);
  const base = optimize(mine);
  const moves = new Map(); // free agent id -> move
  const get = (fa) => moves.get(fa.id) || moves.set(fa.id, { fa, reasons: [], drop: null, sortKey: 0 }).get(fa.id);

  // Rule 1: better than one of my players at his position for the rest of the season.
  for (const fa of D.available) {
    if (fa.ros.fpProj == null || !(fa.ros.proj > 0)) continue; // FantasyPros-ranked players only
    const worst = mine.filter((p) => p.pos === fa.pos).sort((a, b) => a.ros.proj - b.ros.proj)[0];
    if (worst && fa.ros.proj > worst.ros.proj) {
      const m = get(fa);
      m.drop = worst;
      m.reasons.push(`Rest of season: ${f1(fa.ros.proj)} pts${fa.ros.posRank ? ` (${fa.ros.posRank})` : ""} vs ${worst.name}'s ${f1(worst.ros.proj)}${worst.ros.posRank ? ` (${worst.ros.posRank})` : ""}.`);
      m.sortKey = Math.max(m.sortKey, fa.ros.proj - worst.ros.proj);
    }
  }
  // Rule 2: would make my best lineup this week.
  for (const fa of D.available) {
    if (!fa.week.game || fa.week.locked) continue;
    const withFa = optimize([...mine, { ...fa, slotId: 20 }]);
    if (!withFa.ids.has(fa.id)) continue;
    const gain = withFa.total - base.total;
    if (gain <= 0) continue;
    const benched = mine.find((p) => base.ids.has(p.id) && !withFa.ids.has(p.id));
    const m = get(fa);
    m.reasons.push(`This week: ${f1(fa.week.proj)} projected${benched ? ` vs ${benched.name}'s ${f1(benched.week.proj)}` : ""}.`);
    m.sortKey = Math.max(m.sortKey, gain);
    m.startsNow = true;
    if (!m.drop) {
      // Suggested drop: my weakest player at his position for the rest of the season.
      const drop = mine.filter((p) => p.pos === fa.pos).sort((a, b) => a.ros.proj - b.ros.proj)[0] || benched || null;
      m.drop = drop;
      if (drop) {
        m.reasons.push(`Rest of season: ${f1(fa.ros.proj)} pts${fa.ros.posRank ? ` (${fa.ros.posRank})` : ""} vs ${drop.name}'s ${f1(drop.ros.proj)}${drop.ros.posRank ? ` (${drop.ros.posRank})` : ""}.`);
        // Caution (yellow): better this week, but the player you'd drop is better for the rest of the season.
        if (drop.ros.proj > fa.ros.proj) m.caution = true;
      }
    }
  }
  // Caution (yellow): better rest of season, but the player you'd drop should start this week
  // and the free agent wouldn't start in his place.
  for (const m of moves.values()) {
    if (!m.startsNow && m.drop && D.startIds.has(m.drop.id)) {
      m.caution = true;
      m.reasons.push(`This week: ${f1(m.fa.week.proj)} projected vs ${m.drop.name}'s ${f1(m.drop.week.proj)}.`);
    }
  }
  // Hide a move when another free agent at the same position projects at least as much both this
  // week and rest of season (and more on one): only the better move is shown.
  const all = [...moves.values()];
  const beats = (a, b) => a.fa.pos === b.fa.pos && a.fa.week.proj >= b.fa.week.proj && a.fa.ros.proj >= b.fa.ros.proj &&
    (a.fa.week.proj > b.fa.week.proj || a.fa.ros.proj > b.fa.ros.proj);
  return all.filter((m) => !all.some((o) => beats(o, m)))
    .sort((a, b) => !!a.caution - !!b.caution || b.reasons.length - a.reasons.length || b.sortKey - a.sortKey);
}

function renderMoves() {
  const moves = computeMoves();
  const body = moves.length ? moves.map((m) => `<div class="move"><div class="ic ${m.caution ? "warn" : "up"}">${m.caution ? "!" : "+"}</div><div>
      <div class="t">${m.fa.onWaivers ? "Claim" : "Add"} ${esc(m.fa.name)} <span class="dim">· ${esc(m.fa.pos)} · ${esc(m.fa.team)}${m.fa.onWaivers ? " · waivers" : ""}</span>${m.drop ? ` <span class="dim">→ drop</span> <span class="${D.startIds.has(m.drop.id) ? "pill start" : "pill mine"}">${esc(m.drop.name)}</span>` : ""}</div>
      ${m.reasons.map((r) => `<div class="d">${esc(r)}</div>`).join("")}</div></div>`).join("")
    : `<p class="dim">No moves right now. Every free agent and player on waivers projects below your players at his position for the rest of the season, and none would crack your lineup this week.</p>`;
  $("view-moves").innerHTML = `<h2>Recommended moves <small>free agents and waiver claims</small></h2>${body}
    <div class="legend">A move shows up when a free agent or a player on waivers ("Claim") projects more rest-of-season points than one of your players at his position, or would make your best lineup this week. If another available player at the same position projects more both this week and rest of season, only the better one is shown. Yellow means the two projections disagree: the free agent is ahead on one (this week or rest of season) and your player is ahead on the other. Projections are FantasyPros' only; a player they don't project counts as 0.</div>`;
}

// ---------- team rankings ----------
// Rest-of-season value with depth: simulate each remaining week. Every player's weekly score is random around
// his ROS projection per week (spread by position), the best lineup is taken each time, and the average is
// counted. A bench player only adds points in the weeks he'd have outscored a starter at his spot.
const WEEKLY_CV = { QB: 0.35, RB: 0.5, WR: 0.55, TE: 0.6, K: 0.45, "D/ST": 0.6 }; // weekly std dev / mean
const SIMS = 1000;
function rng(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296); }
function simRos(players, seed) {
  const W = D.weeksLeft;
  const pool = players.filter((p) => (p.ros.proj || 0) > 0);
  const means = pool.map((p) => p.ros.proj / W);
  const sds = pool.map((p, i) => (WEEKLY_CV[p.pos] ?? 0.5) * means[i]);
  const rand = rng(seed);
  const gauss = () => { const u = 1 - rand(), v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  let sum = 0;
  for (let n = 0; n < SIMS; n++) {
    const sim = pool.map((p, i) => ({ id: p.id, pos: p.pos, slotId: 20, ros: { proj: Math.max(0, means[i] + sds[i] * gauss()) } }));
    sum += optimize(sim, "ros").total;
  }
  return (sum / SIMS) * W;
}
let rankCache = null;
function renderRankings() {
  if (!rankCache || rankCache.D !== D) {
    rankCache = { D, rows: D.teams.map((t, i) => {
      const best = optimize(t.players, "ros");
      const ros = simRos(t.players, 12345 + i);
      return { t, week: optimize(t.players, "week").total, ros, base: best.total, depth: ros - best.total, actual: starterPts(t.players), live: liveCount(t.players) };
    }) };
  }
  const rows = rankCache.rows.map((r) => ({ ...r }));
  const key = state.lens === "ros" ? "ros" : "week";
  const other = key === "ros" ? "week" : "ros";
  const otherRank = new Map([...rows].sort((a, b) => b[other] - a[other]).map((r, i) => [r.t.id, i + 1]));
  rows.sort((a, b) => b[key] - a[key]);
  const rec = (r) => (r ? `${r.wins}-${r.losses}${r.ties ? `-${r.ties}` : ""}` : "");
  const body = rows.map((r, i) => `<tr class="${r.t.mine ? "mine" : ""}"><td class="l slot">${i + 1}</td>
    <td class="l pl"><span class="pname">${esc(r.t.name)}</span><span class="pmeta">${esc(r.t.owner || "No owner")}${r.t.rec ? ` · ${rec(r.t.rec)}` : ""}</span></td>
    <td class="big">${f1(r[key])}</td><td class="dim">${f1(r[other])} <span class="sm-hide">(#${otherRank.get(r.t.id)})</span></td><td>${r.live ? `<span class="live" title="${r.live} starter${r.live > 1 ? "s" : ""} still playing"></span>` : ""}${f1(r.actual)}</td></tr>`).join("");
  const label = (k) => (k === "ros" ? "ROS pts" : `Wk ${D.sp} proj`);
  $("view-rank").innerHTML = `<div class="table-wrap"><table><tr><th class="l">#</th><th class="l">Team</th><th>${label(key)}</th><th>${label(other)}</th><th title="Points actually scored this week by each team's starters on ESPN">Scored</th></tr>${body}</table></div>
    <div class="legend">Each team's best possible lineup from its current roster, using FantasyPros projections: this week's points, and total rest-of-season points (plus a depth bonus: the points bench players are expected to add in weeks they'd outscore a starter, from simulating each remaining week). Ranked by ${key === "ros" ? "rest of season" : "this week"}; switch at the top. "Scored" is what each team's starters have actually scored this week (ESPN); ${LIVE}means some of a team's starters are still playing.</div>`;
}

// ---------- events ----------
function showView() {
  for (const b of document.querySelectorAll("#nav button")) b.classList.toggle("on", b.dataset.view === state.view);
  $("view-lineup").hidden = state.view !== "lineup";
  $("view-waivers").hidden = state.view !== "waivers";
  $("view-moves").hidden = state.view !== "moves";
  $("view-rank").hidden = state.view !== "rank";
  $("lens").hidden = state.view === "moves";
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.view) { state.view = t.dataset.view; showView(); }
  else if (t.dataset.pos) { state.pos = t.dataset.pos; renderWaivers(); }
  else if (t.dataset.league) {
    if (t.dataset.league === state.league) return;
    state.league = t.dataset.league;
    const u = new URL(location.href); u.searchParams.set("league", state.league); u.searchParams.delete("team"); history.replaceState(null, "", u);
    // Blank the page so the old league's data never shows under the new league's name.
    D = null;
    for (const id of ["view-lineup", "view-waivers", "view-moves", "view-rank", "lens"]) $(id).innerHTML = "";
    $("title").textContent = "Team HQ";
    $("foot").textContent = "";
    $("error").hidden = true;
    renderLeagues();
    run();
  }
  else if (t.dataset.lens) { state.lens = t.dataset.lens; render(); }
  else if (t.id === "refresh") { SNAP = null; run(); }
});

async function run() {
  try { await load(); } catch (e) { console.error(e); $("error").textContent = e.message; $("error").hidden = false; $("sub").textContent = "Couldn't load your team."; }
}
run();
