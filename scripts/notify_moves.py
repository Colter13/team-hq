"""Phone alerts for free-agent moves: every green move, plus yellow moves where the free agent would start.

Checks every ESPN football league on the account behind SWID, finds the green moves from the
Team HQ dashboard's Moves tab (FantasyPros projections, ESPN rosters and free agents) and the
yellow ones whose free agent would make your best lineup this week, and sends each new one to a
phone through ntfy (https://ntfy.sh). A move is sent once while it lasts; if it goes away and comes
back later, it's sent again.

Environment:
  ESPN_S2, SWID   cookies from a signed-in espn.com session (same secrets as refresh.mjs)
  NTFY_TOPIC      the ntfy topic your phone subscribes to (keep it secret: anyone with it can read)
  LEAGUE_IDS      optional, comma-separated; otherwise every league on the account
  STATE_FILE      optional, where sent moves are remembered (default notified.json)

Run:  python3 scripts/notify_moves.py            check now and send alerts
      python3 scripts/notify_moves.py --dry-run  print what would be sent
      python3 scripts/notify_moves.py --test     also send a test notification with the current count
"""
import json
import os
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request

def season_now():
    t = time.gmtime()
    return t.tm_year if t.tm_mon >= 3 else t.tm_year - 1  # the NFL season runs into February


CONFIG = {
    "espn_s2": os.environ.get("ESPN_S2", ""),
    "swid": os.environ.get("SWID", ""),
    "season": int(os.environ.get("SEASON") or season_now()),
    "ntfy_topic": os.environ.get("NTFY_TOPIC", ""),
    "league_ids": [x.strip() for x in os.environ.get("LEAGUE_IDS", "").split(",") if x.strip()],
    "league_id": os.environ.get("LEAGUE_ID", "1731362252"),
}
if not CONFIG["espn_s2"] or not CONFIG["swid"]:
    sys.exit("Set ESPN_S2 and SWID.")
STATE_FILE = os.environ.get("STATE_FILE", "notified.json")

ESPN = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl"
COOKIE = f"espn_s2={CONFIG['espn_s2']}; SWID={CONFIG['swid']}"
SEASON = CONFIG["season"]
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")

POS = {1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "D/ST"}
SLOT_POS = {0: ["QB"], 2: ["RB"], 3: ["RB", "WR"], 4: ["WR"], 5: ["WR", "TE"], 6: ["TE"],
            7: ["QB", "RB", "WR", "TE"], 16: ["D/ST"], 17: ["K"], 23: ["RB", "WR", "TE"]}
LINEUP_SLOTS = [0, 2, 4, 6, 16, 17, 3, 5, 23, 7]  # flexible slots last
FP_TEAM = {"WSH": "WAS", "JAX": "JAC"}


# ---------- fetching ----------
def get_json(url, headers=None, tries=2):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"Accept": "application/json", **(headers or {})})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(2)


def espn(league_id, query, filt=None):
    h = {"Cookie": COOKIE}
    if filt:
        h["X-Fantasy-Filter"] = json.dumps(filt)
    return get_json(f"{ESPN}/seasons/{SEASON}/segments/0/leagues/{league_id}?{query}", h)


def fantasypros(page):
    for i in range(2):
        try:
            req = urllib.request.Request(f"https://www.fantasypros.com/nfl/rankings/{page}.php", headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                html = r.read().decode("utf-8", "replace")
            m = re.search(r"var ecrData = (\{.*?\});\s*\n", html, re.S)
            return json.loads(m.group(1)) if m else {"players": []}
        except Exception:
            if i == 1:
                return {"players": []}
            time.sleep(2)


def leagues():
    if CONFIG.get("league_ids"):
        return [str(i) for i in CONFIG["league_ids"]]
    found = []
    try:
        swid = urllib.parse.quote(CONFIG["swid"])
        j = get_json(f"https://fan.api.espn.com/apis/v2/fans/{swid}?displayHiddenPrefs=true&context=fantasy&useCookieAuth=true",
                     {"Cookie": COOKIE})
        for p in j.get("preferences", []):
            e = (p.get("metaData") or {}).get("entry") or {}
            if e.get("abbrev") == "FFL" and e.get("seasonId") == SEASON:
                found += [str(g["groupId"]) for g in e.get("groups") or []]
    except Exception:
        pass
    return found or [str(CONFIG["league_id"])]


# ---------- FantasyPros matching ----------
def norm(name):
    s = unicodedata.normalize("NFD", name.lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = re.sub(r"\b(jr|sr|ii|iii|iv|v)\b\.?", "", s)
    return re.sub(r"[^a-z]", "", s)


def fp_index(pages):
    idx = {}
    for d in pages:
        for p in d.get("players", []):
            keys = [f"dst|{p['player_team_id']}"] if p["player_position_id"] == "DST" else \
                [f"{norm(p['player_name'])}|{p['player_team_id']}", norm(p["player_name"])]
            for k in keys:
                idx.setdefault(k, p)
    return idx


def fp_find(idx, name, pos, team):
    team = FP_TEAM.get(team, team)
    if pos == "D/ST":
        return idx.get(f"dst|{team}")
    return idx.get(f"{norm(name)}|{team}") or idx.get(norm(name))


def rank_num(r):
    digits = re.sub(r"\D", "", str(r or ""))
    return int(digits) if digits else 9999


# ---------- moves (same rules as the Moves tab) ----------
def build_player(p, slot, pro, sp, fp_week, fp_ros, now_ms):
    pos = POS.get(p["defaultPositionId"], "?")
    team = pro.get(p["proTeamId"], {}).get("abbr", "FA")
    game = pro.get(p["proTeamId"], {}).get("game")
    stats = [s for s in p.get("stats") or [] if s.get("seasonId") == SEASON]
    espn_week = next((s["appliedTotal"] for s in stats if s["scoringPeriodId"] == sp and s["statSourceId"] == 1 and s["statSplitTypeId"] == 1), None)
    espn_ros = next((s["appliedTotal"] for s in stats if s["scoringPeriodId"] == 0 and s["statSourceId"] == 1 and s["statSplitTypeId"] == 0), None)
    fw = fp_find(fp_week, p["fullName"], pos, team)
    fr = fp_find(fp_ros, p["fullName"], pos, team)
    fw_proj = float(fw.get("r2p_pts") or fw.get("fantasy_pts") or 0) if fw and (fw.get("r2p_pts") or fw.get("fantasy_pts")) is not None else None
    fr_proj = float(fr["r2p_pts"]) if fr and fr.get("r2p_pts") is not None else None
    return {
        "id": p["id"], "name": p["fullName"], "pos": pos, "team": team, "slot": slot,
        "injury": p.get("injuryStatus") if p.get("injuryStatus") not in (None, "ACTIVE", "NORMAL") else None,
        "game": game, "locked": bool(game and game["date"] <= now_ms),
        "week": 0.0 if not game else (fw_proj if fw_proj is not None else (espn_week or 0.0)),
        "ros": fr_proj if fr_proj is not None else (espn_ros or 0.0),
        "ros_fp": fr_proj is not None, "ros_rank": fr.get("pos_rank") if fr else None,
    }


def optimize(players, slot_counts):
    left = {s: slot_counts.get(str(s), 0) for s in LINEUP_SLOTS}
    lineup = []
    for p in players:
        if p["locked"] and p["slot"] not in (20, 21) and left.get(p["slot"], 0) > 0:
            left[p["slot"]] -= 1
            lineup.append(p)
    used = {p["id"] for p in lineup}
    pool = sorted([p for p in players if p["id"] not in used and not p["locked"] and p["slot"] != 21], key=lambda p: -p["week"])
    for s in LINEUP_SLOTS:
        while left[s] > 0:
            p = next((x for x in pool if x["id"] not in used and x["pos"] in SLOT_POS[s]), None)
            if not p:
                break
            used.add(p["id"])
            left[s] -= 1
            lineup.append(p)
    return {p["id"] for p in lineup}, sum(p["week"] for p in lineup)


def pro_teams(sp, cache):
    """NFL teams by id: abbreviation and this scoring period's game (None on a bye)."""
    if sp not in cache:
        game = get_json(f"{ESPN}/seasons/{SEASON}?view=proTeamSchedules_wl", {"Cookie": COOKIE})
        pro = {}
        for t in game["settings"]["proTeams"]:
            g = (t.get("proGamesByScoringPeriod") or {}).get(str(sp), [None])[0]
            pro[t["id"]] = {"abbr": t["abbrev"].upper(), "game": {"date": g["date"]} if g else None}
        cache[sp] = pro
    return cache[sp]


def find_my_team(base):
    return next((t for t in base["teams"] if t.get("primaryOwner") == CONFIG["swid"] or CONFIG["swid"] in (t.get("owners") or [])), None)


def green_moves(league_id, fp_week, fp_ros, pro_cache):
    base = espn(league_id, "view=mSettings&view=mStatus&view=mTeam")
    sp = base["scoringPeriodId"]
    slot_counts = base["settings"]["rosterSettings"]["lineupSlotCounts"]
    me = find_my_team(base)
    if not me:
        return base["settings"]["name"], []

    pro = pro_teams(sp, pro_cache)
    now_ms = time.time() * 1000

    lg = espn(league_id, f"view=mRoster&scoringPeriodId={sp}")
    fa = espn(league_id, f"view=kona_player_info&scoringPeriodId={sp}", {"players": {
        "filterStatus": {"value": ["FREEAGENT"]}, "filterSlotIds": {"value": [0, 2, 4, 6, 16, 17]},
        "sortPercOwned": {"sortPriority": 1, "sortAsc": False}, "limit": 300,
        "filterStatsForTopScoringPeriodIds": {"value": 1, "additionalValue": [f"11{SEASON}{sp}", f"10{SEASON}"]},
    }})
    team = next(t for t in lg["teams"] if t["id"] == me["id"])
    rostered = {e["playerId"] for t in lg["teams"] for e in t["roster"]["entries"]}
    mine = [build_player(e["playerPoolEntry"]["player"], e["lineupSlotId"], pro, sp, fp_week, fp_ros, now_ms)
            for e in team["roster"]["entries"]]
    mine = [p for p in mine if p["slot"] != 21]
    fas = [build_player(x["player"], 20, pro, sp, fp_week, fp_ros, now_ms) for x in fa["players"] if x["id"] not in rostered]

    start_ids, base_total = optimize(mine, slot_counts)
    moves = {}
    # Rule 1: better rest of season than one of my players at his position.
    for f in fas:
        if not f["ros_fp"] or f["ros"] <= 0:
            continue
        same = sorted([p for p in mine if p["pos"] == f["pos"]], key=lambda p: p["ros"])
        if same and f["ros"] > same[0]["ros"]:
            w = same[0]
            moves[f["id"]] = {"fa": f, "drop": w, "starts": False,
                              "lines": [f"ROS {f['ros']:.1f} ({f['ros_rank'] or '-'}) vs {w['name']} {w['ros']:.1f} ({w['ros_rank'] or '-'})"]}
    # Rule 2: would make my best lineup this week.
    for f in fas:
        if not f["game"] or f["locked"]:
            continue
        ids, total = optimize(mine + [f], slot_counts)
        if f["id"] not in ids or total - base_total <= 0:
            continue
        benched = next((p for p in mine if p["id"] in start_ids and p["id"] not in ids), None)
        m = moves.setdefault(f["id"], {"fa": f, "drop": None, "starts": False, "lines": []})
        m["starts"] = True
        m["lines"].append(f"This week {f['week']:.1f}" + (f" vs {benched['name']} {benched['week']:.1f}" if benched else ""))
        if not m["drop"]:
            # Suggested drop: my weakest player at his position for the rest of the season.
            same = sorted([p for p in mine if p["pos"] == f["pos"]], key=lambda p: p["ros"])
            drop = same[0] if same else benched
            m["drop"] = drop
            if drop and drop["ros"] > f["ros"]:
                m["caution"] = True
    # Yellow: better rest of season, but the drop should start this week and he wouldn't.
    for m in moves.values():
        if not m["starts"] and m["drop"] and m["drop"]["id"] in start_ids:
            m["caution"] = True
    if "--all" in sys.argv:  # debugging: also list the yellow moves
        for m in moves.values():
            if m.get("caution"):
                print(f"[yellow] {base['settings']['name']}: add {m['fa']['name']}, drop {m['drop']['name'] if m['drop'] else '-'} | " + "; ".join(m["lines"]))
    # Drop a move when another free agent at the same position projects at least as much both this week
    # and rest of season (and more on one), as on the Moves tab.
    def beats(a, b):
        a, b = a["fa"], b["fa"]
        return (a["pos"] == b["pos"] and a["week"] >= b["week"] and a["ros"] >= b["ros"]
                and (a["week"] > b["week"] or a["ros"] > b["ros"]))
    kept = [m for m in moves.values() if not any(beats(o, m) for o in moves.values())]
    # Send green moves, plus yellow ones where the free agent would start for you this week.
    return base["settings"]["name"], [m for m in kept if not m.get("caution") or m["starts"]]


# ---------- notify ----------
def send(title, body, tags="football", priority="default"):
    topic = CONFIG.get("ntfy_topic")
    if not topic:
        sys.exit("Set NTFY_TOPIC (the ntfy topic your phone subscribes to).")
    req = urllib.request.Request(f"https://ntfy.sh/{urllib.parse.quote(topic)}", data=body.encode(), method="POST",
                                 headers={"Title": title.encode("utf-8").decode("latin-1", "ignore"), "Tags": tags, "Priority": priority})
    urllib.request.urlopen(req, timeout=20).read()


def main():
    dry = "--dry-run" in sys.argv
    if not dry and not CONFIG.get("ntfy_topic"):
        sys.exit("NTFY_TOPIC isn't set, so nothing can be sent. Add it as a repository secret.")
    pages = ["qb", "ppr-rb", "ppr-wr", "ppr-te", "k", "dst"]
    fp_week = fp_index([fantasypros(p) for p in pages])
    fp_ros = fp_index([fantasypros(f"ros-{p}") for p in pages])
    if not fp_week or not fp_ros:
        sys.exit("Couldn't load FantasyPros rankings; not sending anything.")
    sent = json.load(open(STATE_FILE)) if os.path.exists(STATE_FILE) else []
    print(f"Season {SEASON}; {len(fp_week)} weekly and {len(fp_ros)} rest-of-season FantasyPros entries.")
    current, pro_cache, failed, checked = [], {}, [], []
    for lid in leagues():
        try:
            name, moves = green_moves(lid, fp_week, fp_ros, pro_cache)
            checked.append(name)
        except Exception as e:
            print(f"League {lid}: {type(e).__name__}: {e}")
            failed.append(lid)
            continue
        for m in moves:
            key = f"{lid}|{m['fa']['id']}|{m['drop']['id'] if m['drop'] else ''}"
            current.append(key)
            if key in sent:
                continue
            title = f"{name}: add {m['fa']['name']}" + (f", drop {m['drop']['name']}" if m["drop"] else "")
            body = "\n".join(m["lines"])
            if m.get("caution"):
                body += f"\nCaution: {m['drop']['name']} projects more for the rest of the season." if m["drop"] else ""
            if dry:
                print("[dry run] " + title + "\n  " + body.replace("\n", "\n  "))
            else:
                send(title, body)  # details stay out of the log, which is public on a public repo
    print(f"Checked {len(checked)} league(s); {len(current)} move(s) to send right now.")
    if "--test" in sys.argv and not dry:
        send("Free agent alerts are working",
             f"Checked {', '.join(checked) or 'no leagues'}. {len(current)} move(s) right now (green, or yellow that would start). "
             "You'll get a notification like this for each new one.")
    if not dry:
        # Remember what's currently showing, so each move is sent once while it lasts.
        json.dump(current, open(STATE_FILE, "w"))
    if failed:
        sys.exit(f"Couldn't check league(s) {', '.join(failed)}; see above.")


if __name__ == "__main__":
    main()
