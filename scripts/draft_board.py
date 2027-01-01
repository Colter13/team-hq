"""Build draft/data/board.json for the draft assistant (draft/index.html).

The board holds every draftable player with ESPN's projected points, bye week and draft rank (ESPN's
average draft position once real drafts are happening), plus each of your leagues' draft settings.

Which season it uses:
- the upcoming season, once ESPN has published its projections and until its week 1 is over;
- otherwise the last finished season, as a practice board. (ESPN puts a finished season's preseason
  projections back; during a season they are replaced by rest-of-season numbers, so that season is skipped.)

FantasyPros' consensus draft ranks are blended in when their page is for the same season.

Env: ESPN_S2, SWID (optional: without them, league settings come from data/snapshot.json and
players are scored with ESPN's standard PPR rules).
Usage: python3 scripts/draft_board.py [--season YEAR] [--out FILE]
"""
import argparse
import datetime
import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request

ESPN = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons"
FP = "https://www.fantasypros.com/nfl/rankings/"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
SNAPSHOT = os.path.join(ROOT, "data", "snapshot.json")
POS = {1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "D/ST"}
FP_TEAM = {"WSH": "WAS", "JAX": "JAC"}  # ESPN abbreviation -> FantasyPros abbreviation
POOL = 400  # players fetched, by ESPN draft rank
MIN_PROJECTED = 200  # a season counts as published once this many players have projections
NO_ADP = 169  # ESPN reports about 170 for a player who isn't being drafted

S2, SWID = os.environ.get("ESPN_S2", ""), os.environ.get("SWID", "")


def get(url, headers=None, raw=False, tries=3):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=60) as r:
                body = r.read().decode("utf-8", "replace")
                return body if raw else json.loads(body)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404) or i == tries - 1:
                raise
        except Exception:
            if i == tries - 1:
                raise
        time.sleep(2 * (i + 1))


def espn(path, filt=None, private=False):
    h = {"Accept": "application/json"}
    if private:
        h["Cookie"] = f"espn_s2={S2}; SWID={SWID}"
    if filt:
        h["X-Fantasy-Filter"] = json.dumps(filt)
    return get(f"{ESPN}/{path}", h)


def fetch_players(season, scoring, league=None):
    """The player pool, scored with the league's own rules when a league is given."""
    where = f"leagues/{league}" if league else "leaguedefaults/3"  # 3 = ESPN's standard PPR
    filt = {"players": {
        "limit": POOL,
        "sortDraftRanks": {"sortPriority": 100, "sortAsc": True, "value": scoring},
        "filterStatsForTopScoringPeriodIds": {"value": 1, "additionalValue": [f"10{season}", f"00{season}"]},
    }}
    return espn(f"{season}/segments/0/{where}?view=kona_player_info", filt, private=bool(league)).get("players", [])


def season_points(p, season, source):
    """Full-season points: source 1 = projected, 0 = actual."""
    return next((s.get("appliedTotal") or 0 for s in p.get("stats") or []
                 if s.get("seasonId") == season and s.get("scoringPeriodId") == 0
                 and s.get("statSourceId") == source and s.get("statSplitTypeId") == 0), 0)


def norm(name):
    s = "".join(c for c in unicodedata.normalize("NFD", name.lower()) if not unicodedata.combining(c))
    return re.sub(r"[^a-z]", "", re.sub(r"\b(jr|sr|ii|iii|iv|v)\b\.?", "", s))


def fantasypros(season, scoring):
    """name|team -> consensus draft rank, or {} if the page can't be read or is for another season."""
    page = {"PPR": "ppr-cheatsheets", "HALF": "half-point-ppr-cheatsheets"}.get(scoring, "consensus-cheatsheets")
    try:
        m = re.search(r"var ecrData = (\{.*?\});\s*\n", get(f"{FP}{page}.php", {"User-Agent": UA, "Accept": "text/html"}, raw=True), re.S)
        d = json.loads(m.group(1)) if m else {}
    except Exception as e:
        print(f"FantasyPros: {e}")
        return {}
    if str(d.get("year")) != str(season):
        print(f"FantasyPros' draft ranks are for {d.get('year')}, not {season}; leaving them out.")
        return {}
    out = {}
    for p in d.get("players") or []:
        team = p.get("player_team_id")
        key = f"dst|{team}" if p.get("player_position_id") == "DST" else f"{norm(p.get('player_name') or '')}|{team}"
        out[key] = p.get("rank_ecr")
    return out


def build_players(raw, season, teams, fp, practice):
    out = []
    for x in raw:
        p = x["player"]
        pos = POS.get(p.get("defaultPositionId"))
        proj = season_points(p, season, 1)
        rank = ((p.get("draftRanksByRankType") or {}).get("PPR") or {}).get("rank")
        if not pos or not rank or proj <= 0:
            continue
        team, bye = teams.get(p.get("proTeamId"), ("FA", 0))
        adp = (p.get("ownership") or {}).get("averageDraftPosition") or 0
        fp_team = FP_TEAM.get(team, team)
        row = {"id": p["id"], "name": p["fullName"], "pos": pos, "team": team, "bye": bye, "proj": round(proj, 1), "rank": rank}
        if 0 < adp < NO_ADP:
            row["adp"] = round(adp, 1)
        ecr = fp.get(f"dst|{fp_team}" if pos == "D/ST" else f"{norm(p['fullName'])}|{fp_team}")
        if ecr:
            row["fp"] = ecr
        inj = p.get("injuryStatus")
        if not practice and inj and inj not in ("ACTIVE", "NORMAL"):  # today's injuries mean nothing on a past season's board
            row["inj"] = inj
        out.append(row)
    return sorted(out, key=lambda r: r["rank"])


def league_settings(season, practice):
    """Each league's size, roster and draft settings: from ESPN with cookies, else from the Team HQ snapshot."""
    data = json.load(open(SNAPSHOT))["data"]
    out = []
    for lg in data["/api/leagues"]:
        base = data[f"/api/espn/league/{lg['id']}?view=mSettings&view=mStatus&view=mTeam"]
        found = None
        if S2 and SWID:
            # The new season's league exists once it has been renewed; practice uses the league as it is today.
            for y in dict.fromkeys([base["seasonId"]] if practice else [season, base["seasonId"]]):
                try:
                    found = espn(f"{y}/segments/0/leagues/{lg['id']}?view=mSettings&view=mTeam", private=True)
                    found["renewed"] = y == season
                    break
                except urllib.error.HTTPError as e:
                    print(f"League {lg['id']} {y}: HTTP {e.code}")
        b = found or base
        st = b["settings"]
        rec = next((i["points"] for i in st["scoringSettings"]["scoringItems"] if i["statId"] == 53), 0)
        draft = st.get("draftSettings") or {}
        ids = {t["id"] for t in b["teams"]}
        order = [i for i in draft.get("pickOrder") or [] if i in ids]
        ready = bool(found and found["renewed"] and len(order) == len(ids))
        out.append({
            "id": str(lg["id"]), "name": st["name"], "teamId": lg["teamId"],
            "scoring": "PPR" if rec >= 1 else "HALF" if rec >= 0.5 else "STANDARD",
            "slots": {k: v for k, v in st["rosterSettings"]["lineupSlotCounts"].items() if v},
            "teams": [{"id": t["id"], "name": (t.get("name") or f"Team {t['id']}").strip()} for t in b["teams"]],
            "draftType": draft.get("type"), "order": order if ready else None,
        })
    return out


def pick_season():
    """(season, practice) to build, or None when the current board should be left alone."""
    now = datetime.datetime.now(datetime.timezone.utc)
    for y in (now.year + 1, now.year):
        try:
            week = espn(str(y))["currentScoringPeriod"]["id"]
        except urllib.error.HTTPError:
            continue  # ESPN hasn't opened that season yet
        if week <= 1:
            raw = fetch_players(y, "PPR")
            if sum(season_points(x["player"], y, 1) > 0 for x in raw) >= MIN_PROJECTED:
                return y, False
            continue  # opened, but no projections yet
        try:  # that season is under way: keep the board you drafted from
            if json.load(open(os.path.join(ROOT, "draft", "data", "board.json")))["season"] == y:
                return None
        except (OSError, ValueError, KeyError):
            pass
        if week <= 18:
            return y - 1, True
        return y, True
    return now.year - 1, True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--season", type=int, help="build a practice board for this past season")
    ap.add_argument("--out", default=os.path.join(ROOT, "draft", "data", "board.json"))
    ap.add_argument("--actual", action="store_true", help="add the points each player really scored (for draft_backtest.mjs)")
    a = ap.parse_args()
    pick = (a.season, True) if a.season else pick_season()
    if not pick:
        print("The season has started; keeping the board as it is.")
        return
    season, practice = pick
    leagues = league_settings(season, practice)
    pro = espn(f"{season}?view=proTeamSchedules_wl")["settings"]["proTeams"]
    teams = {t["id"]: (t["abbrev"].upper(), t.get("byeWeek") or 0) for t in pro}
    pools = {}
    for lg in leagues:
        raw = None
        if S2 and SWID and not practice:
            try:
                raw = fetch_players(season, "PPR", lg["id"])
            except urllib.error.HTTPError as e:  # not renewed yet
                print(f"League {lg['id']} players {season}: HTTP {e.code}; using ESPN's standard PPR scoring.")
        raw = raw or fetch_players(season, "PPR")
        rows = build_players(raw, season, teams, {} if practice else fantasypros(season, lg["scoring"]), practice)
        if a.actual:
            actual = {x["player"]["id"]: round(season_points(x["player"], season, 0), 1) for x in raw}
            for r in rows:
                r["actual"] = actual[r["id"]]
        if len(rows) < MIN_PROJECTED:
            sys.exit(f"Only {len(rows)} players have projections for {season}.")
        lg["pool"] = next((k for k, v in pools.items() if v == rows), None) or f"p{len(pools) + 1}"
        pools[lg["pool"]] = rows
    board = {"season": season, "practice": practice, "leagues": leagues, "pools": pools}
    try:  # don't commit a new copy when nothing changed
        old = json.load(open(a.out))
        old.pop("generated", None)
        if old == json.loads(json.dumps(board)):
            print("No changes.")
            return
    except (OSError, ValueError):
        pass
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w") as f:
        json.dump({"generated": int(time.time() * 1000), **board}, f, separators=(",", ":"))
    n = {k: len(v) for k, v in pools.items()}
    print(f"Wrote the {season} {'practice ' if practice else ''}board: {len(leagues)} league(s), players {n}.")


if __name__ == "__main__":
    main()
