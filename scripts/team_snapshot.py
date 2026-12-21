"""Build the data snapshot for the hosted Team HQ dashboard (GitHub Pages).

Fetches every ESPN and FantasyPros response the dashboard asks for, keyed by the same
/api/... URL the local server answers, and writes data/snapshot.json. The ESPN
cookies stay in the workflow's secrets; only the league data is written out.

Env: ESPN_S2, SWID (required), SEASON (default 2026), LEAGUE_IDS (optional, comma-separated;
otherwise every football league on the ESPN profile), MAIN_LEAGUE_ID (optional, listed first).
Local test: python3 scripts/team_snapshot.py --config path/to/config.json
"""
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ESPN = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl"
FP = "https://www.fantasypros.com/nfl/rankings/"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")
OUT = (sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv
       else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "snapshot.json"))
FP_FIELDS = ("player_name", "player_team_id", "player_position_id", "r2p_pts", "fantasy_pts", "pos_rank", "rank_ecr")

if "--config" in sys.argv:
    cfg = json.load(open(sys.argv[sys.argv.index("--config") + 1]))
    S2, SWID, SEASON = cfg["espn_s2"], cfg["swid"], int(cfg.get("season", 2026))
    LEAGUE_IDS = [str(i) for i in cfg.get("league_ids") or []]
    MAIN = str(cfg.get("league_id", ""))
else:
    S2, SWID = os.environ.get("ESPN_S2", ""), os.environ.get("SWID", "")
    SEASON = int(os.environ.get("SEASON") or 2026)
    LEAGUE_IDS = [i.strip() for i in os.environ.get("LEAGUE_IDS", "").split(",") if i.strip()]
    MAIN = os.environ.get("MAIN_LEAGUE_ID", "")
if not S2 or not SWID:
    sys.exit("ESPN_S2 and SWID are required.")
COOKIE = f"espn_s2={S2}; SWID={SWID}"


def get(url, headers=None, raw=False, tries=3):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=headers or {})
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read().decode("utf-8", "replace")
                return body if raw else json.loads(body)
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(2 * (i + 1))


def espn(path, query, filt=None):
    h = {"Cookie": COOKIE, "Accept": "application/json"}
    if filt:
        h["X-Fantasy-Filter"] = json.dumps(filt)
    return get(f"{ESPN}/seasons/{SEASON}{path}?{query}", h)


STAT_KEYS = ("seasonId", "scoringPeriodId", "statSourceId", "statSplitTypeId", "appliedTotal")


def slim_player(p, sp):
    """Only the player fields the dashboard reads: the two projections it uses and this week's actual points."""
    def keep(s):
        if s.get("seasonId") != SEASON:
            return False
        if s.get("statSourceId") == 1:
            return s.get("scoringPeriodId") in (0, sp)
        return s.get("statSourceId") == 0 and s.get("scoringPeriodId") == sp and s.get("statSplitTypeId") == 1
    stats = [{k: s.get(k) for k in STAT_KEYS} for s in p.get("stats") or [] if keep(s)]
    return {"id": p.get("id"), "fullName": p.get("fullName"), "defaultPositionId": p.get("defaultPositionId"),
            "proTeamId": p.get("proTeamId"), "injuryStatus": p.get("injuryStatus"), "stats": stats}


def slim_roster(lg, sp):
    return {"teams": [{"id": t["id"], "roster": {"entries": [
        {"playerId": e["playerId"], "lineupSlotId": e["lineupSlotId"],
         "playerPoolEntry": {"player": slim_player(e["playerPoolEntry"]["player"], sp)}}
        for e in (t.get("roster") or {}).get("entries", [])]}} for t in lg["teams"]]}


def slim_fa(fa, sp):
    return {"players": [{"id": x["id"], "status": x.get("status"), "player": slim_player(x["player"], sp)} for x in fa.get("players", [])]}


def slim_schedule(game, weeks):
    return {"settings": {"proTeams": [{"id": t["id"], "abbrev": t["abbrev"], "proGamesByScoringPeriod": {
        str(w): t.get("proGamesByScoringPeriod", {}).get(str(w)) for w in weeks if t.get("proGamesByScoringPeriod", {}).get(str(w))}}
        for t in game["settings"]["proTeams"]]}}


def slim_base(b):
    st = b["settings"]
    return {"seasonId": b["seasonId"], "scoringPeriodId": b["scoringPeriodId"], "status": {"finalScoringPeriod": b.get("status", {}).get("finalScoringPeriod")},
            "settings": {"name": st["name"], "scoringSettings": {"scoringItems": [{"statId": i["statId"], "points": i["points"]} for i in st["scoringSettings"]["scoringItems"]]},
                         "rosterSettings": {"lineupSlotCounts": st["rosterSettings"]["lineupSlotCounts"]}},
            "teams": [{"id": t["id"], "name": t.get("name"), "primaryOwner": t.get("primaryOwner"), "owners": t.get("owners"),
                       "record": {"overall": (t.get("record") or {}).get("overall")}} for t in b["teams"]],
            "members": [{"id": m["id"], "firstName": m.get("firstName"), "lastName": m.get("lastName")} for m in b.get("members", [])]}


def fp(page):
    try:
        html = get(FP + page + ".php", {"User-Agent": UA, "Accept": "text/html"}, raw=True)
        m = re.search(r"var ecrData = (\{.*?\});\s*\n", html, re.S)
        if not m:
            return {"error": f"No rankings found on FantasyPros page {page}", "page": page}
        d = json.loads(m.group(1))
        return {"last_updated_ts": d.get("last_updated_ts"),
                "players": [{k: p.get(k) for k in FP_FIELDS} for p in d.get("players", [])]}
    except Exception as e:
        return {"error": f"FantasyPros: {e}", "page": page}


def scoreboard(week):
    """Each NFL team's game state this week from ESPN's scoreboard: "pre", "in" (in progress) or "post" (final)."""
    try:
        sb = get(f"https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=2&week={week}&dates={SEASON}",
                 {"User-Agent": UA, "Accept": "application/json"})
        teams = {}
        for ev in sb.get("events") or []:
            state = ((ev.get("status") or {}).get("type") or {}).get("state")
            for c in ((ev.get("competitions") or [{}])[0]).get("competitors") or []:
                teams[str(c["team"]["id"])] = state
        return {"teams": teams}
    except Exception as e:
        return {"error": f"NFL scoreboard: {e}"}


def leagues():
    if LEAGUE_IDS:
        found = [{"id": i, "name": None, "teamId": None} for i in LEAGUE_IDS]
    else:
        found = []
        prefs = get(f"https://fan.api.espn.com/apis/v2/fans/{urllib.parse.quote(SWID)}?displayHiddenPrefs=true&context=fantasy&useCookieAuth=true",
                    {"Cookie": COOKIE, "Accept": "application/json"}).get("preferences", [])
        for p in prefs:
            e = (p.get("metaData") or {}).get("entry") or {}
            if e.get("abbrev") == "FFL" and e.get("seasonId") == SEASON:
                for g in e.get("groups") or []:
                    found.append({"id": str(g["groupId"]), "name": g.get("groupName"), "teamId": e.get("entryId")})
    found.sort(key=lambda l: l["id"] != MAIN)
    return found


def main():
    data = {}
    lgs = leagues()
    if not lgs:
        sys.exit("No leagues found for this season.")
    # The hosted page finds your team from teamId in /api/leagues, so no swid is published.
    data["/api/config"] = {"leagueId": lgs[0]["id"], "season": SEASON, "swid": None, "teamId": None}
    data["/api/leagues"] = lgs
    game = espn("", "view=proTeamSchedules_wl")
    pages, weeks = set(), set()
    for lg in lgs:
        lid = lg["id"]
        q = "view=mSettings&view=mStatus&view=mTeam"
        base = espn(f"/segments/0/leagues/{lid}", q)
        data[f"/api/espn/league/{lid}?{q}"] = slim_base(base)
        sp = base["scoringPeriodId"]
        weeks.add(sp)
        if lg["teamId"] is None:  # LEAGUE_IDS given: find your team by swid here instead of in the page
            mine = next((t for t in base["teams"] if t.get("primaryOwner") == SWID or SWID in (t.get("owners") or [])), None)
            lg["teamId"] = mine and mine["id"]
        q = f"view=mRoster&scoringPeriodId={sp}"
        data[f"/api/espn/league/{lid}?{q}"] = slim_roster(espn(f"/segments/0/leagues/{lid}", q), sp)
        fa_filter = {"players": {
            "filterStatus": {"value": ["FREEAGENT", "WAIVERS"]},  # waivers: e.g. free agents whose game this week has started
            "filterSlotIds": {"value": [0, 2, 4, 6, 16, 17]},
            "sortPercOwned": {"sortPriority": 1, "sortAsc": False},
            "limit": 300,
            "filterStatsForTopScoringPeriodIds": {"value": 1, "additionalValue": [f"11{SEASON}{sp}", f"10{SEASON}", f"01{SEASON}{sp}"]},
        }}
        q = f"view=kona_player_info&scoringPeriodId={sp}"
        data[f"/api/espn/league/{lid}?{q}"] = slim_fa(espn(f"/segments/0/leagues/{lid}", q, fa_filter), sp)
        rec = next((s["points"] for s in base["settings"]["scoringSettings"]["scoringItems"] if s["statId"] == 53), 0)
        pre = "ppr-" if rec >= 1 else "half-point-ppr-" if rec >= 0.5 else ""
        pages |= {"qb", f"{pre}rb", f"{pre}wr", f"{pre}te", "k", "dst", f"{pre}flex",
                  "ros-qb", f"ros-{pre}rb", f"ros-{pre}wr", f"ros-{pre}te", "ros-k", "ros-dst", f"ros-{pre}flex"}
    data["/api/espn/game?view=proTeamSchedules_wl"] = slim_schedule(game, weeks)
    for w in sorted(weeks):
        data[f"/api/nfl/scoreboard?week={w}"] = scoreboard(w)
    with ThreadPoolExecutor(4) as ex:
        for page, d in zip(sorted(pages), ex.map(fp, sorted(pages))):
            data[f"/api/fp/{page}"] = d
    errors = [k for k, v in data.items() if k.startswith("/api/fp/") and isinstance(v, dict) and v.get("error")]
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    try:  # leave the file alone when nothing changed, so the workflow doesn't commit a new copy every run
        if json.load(open(OUT)).get("data") == json.loads(json.dumps(data)):
            print("No changes since the last snapshot.")
            return
    except (OSError, ValueError):
        pass
    with open(OUT, "w") as f:
        json.dump({"generated": int(time.time() * 1000), "data": data}, f, separators=(",", ":"))
    print(f"Wrote snapshot: {len(lgs)} league(s), {len(pages)} FantasyPros pages, {os.path.getsize(OUT) // 1024} KB."
          + (f" {len(errors)} FantasyPros page(s) failed." if errors else ""))
    if len(errors) == len(pages):
        sys.exit("Every FantasyPros page failed.")


if __name__ == "__main__":
    main()
