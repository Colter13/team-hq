"""Phone alerts when you should change your starting lineup.

For every ESPN football league on the account behind SWID, compares your current starters with
your best lineup this week (FantasyPros projections, the same optimizer as Team HQ's Start/Sit and
Moves tabs) and sends a notification through ntfy when:
  - a starter is ruled out (OUT, IR or suspended) or on a bye and someone on your bench can fill in,
  - a starter is out or on a bye and nobody on your bench can fill in (so you need a free agent), or
  - a bench player is projected higher than a starter he could replace (any gain; set
    LINEUP_MIN_GAIN to require more points).
Players whose games have started are never moved. Each suggestion is sent once while it lasts; if
it changes (new injury, new projections) the new one is sent.

Environment:
  ESPN_S2, SWID     cookies from a signed-in espn.com session
  NTFY_TOPIC        the ntfy topic your phone subscribes to
  LEAGUE_IDS        optional, comma-separated; otherwise every league on the account
  LINEUP_MIN_GAIN   optional, points a swap must add beyond 0 to be worth a ping (default 0)
  LINEUP_STATE_FILE optional, where sent suggestions are remembered (default lineup_notified.json)

Run:  python3 scripts/notify_lineup.py            check now and send alerts
      python3 scripts/notify_lineup.py --dry-run  print what would be sent
      python3 scripts/notify_lineup.py --test     also send a test notification
"""
import json
import os
import sys
import time

import notify_moves as nm

MIN_GAIN = float(os.environ.get("LINEUP_MIN_GAIN") or 0)
STATE_FILE = os.environ.get("LINEUP_STATE_FILE", "lineup_notified.json")
OUT_STATUS = {"OUT", "INJURY_RESERVE", "SUSPENSION"}  # won't play: projected 0
INJ_SHORT = {"QUESTIONABLE": "Q", "DOUBTFUL": "D", "OUT": "O", "INJURY_RESERVE": "IR", "SUSPENSION": "SSPD", "DAY_TO_DAY": "DTD"}
BENCH, IR = 20, 21


def dead(p):
    """Why an unlocked player won't score this week, or None."""
    if p["locked"]:
        return None
    if not p["game"]:
        return "bye"
    if p["injury"] in OUT_STATUS:
        return INJ_SHORT[p["injury"]]
    return None


def label(p):
    tag = dead(p) or INJ_SHORT.get(p["injury"] or "")
    return f"{p['name']} {p['week']:.1f}" + (f" ({tag})" if tag else "")


def check_lineup(roster, slot_counts):
    """Compare current starters with the best lineup. Returns a suggestion dict or None.

    roster: players from nm.build_player (IR slot excluded)."""
    for p in roster:
        if dead(p):
            p["week"] = 0.0
    starters = [p for p in roster if p["slot"] not in (BENCH, IR)]
    best_ids, best_total = nm.optimize(roster, slot_counts)
    current_total = sum(p["week"] for p in starters)
    start_ids = {p["id"] for p in starters}
    ins = sorted([p for p in roster if p["id"] in best_ids and p["id"] not in start_ids], key=lambda p: -p["week"])
    outs = sorted([p for p in starters if p["id"] not in best_ids], key=lambda p: p["week"])
    # Starters who won't play and stay in the best lineup: nobody on the bench can take the spot.
    holes = [p for p in starters if p["id"] in best_ids and dead(p)]
    gain = best_total - current_total
    urgent = any(dead(p) for p in outs)
    if not holes and not (ins or outs):
        return None
    if not urgent and gain <= MIN_GAIN + 0.05:  # ignore ties and rounding noise
        if not holes:
            return None
        ins, outs = [], []  # only the hole is worth a ping
    return {"ins": ins, "outs": outs, "holes": holes, "gain": gain, "urgent": urgent or bool(holes)}


def message(league_name, s):
    names = lambda ps: ", ".join(p["name"] for p in ps)
    if s["holes"]:
        title = f"{league_name}: {names(s['holes'])} won't play, no bench replacement"
    elif s["ins"] and s["outs"]:
        title = f"{league_name}: start {names(s['ins'])} over {names(s['outs'])}"
    elif s["ins"]:
        title = f"{league_name}: start {names(s['ins'])}"
    else:
        title = f"{league_name}: bench {names(s['outs'])}"
    lines = []
    if s["ins"]:
        lines.append("Start: " + ", ".join(label(p) for p in s["ins"]))
    if s["outs"]:
        lines.append("Bench: " + ", ".join(label(p) for p in s["outs"]))
    if s["ins"] or s["outs"]:
        lines.append(f"+{s['gain']:.1f} projected points")
    for p in s["holes"]:
        lines.append(f"{label(p)} won't play and nobody on your bench can fill the spot. Check free agents.")
    return title, "\n".join(lines)


def key(lid, sp, s):
    ids = lambda ps: ",".join(str(i) for i in sorted(p["id"] for p in ps))
    return f"{lid}|{sp}|in:{ids(s['ins'])}|out:{ids(s['outs'])}|holes:{ids(s['holes'])}"


def league_lineup(lid, fp_week, fp_ros, pro_cache):
    base = nm.espn(lid, "view=mSettings&view=mStatus&view=mTeam")
    name = base["settings"]["name"]
    sp = base["scoringPeriodId"]
    final = (base.get("status") or {}).get("finalScoringPeriod")
    me = nm.find_my_team(base)
    if not me or (final and sp > final):
        return name, sp, None
    pro = nm.pro_teams(sp, pro_cache)
    lg = nm.espn(lid, f"view=mRoster&scoringPeriodId={sp}")
    team = next(t for t in lg["teams"] if t["id"] == me["id"])
    now_ms = time.time() * 1000
    roster = [nm.build_player(e["playerPoolEntry"]["player"], e["lineupSlotId"], pro, sp, fp_week, fp_ros, now_ms)
              for e in team["roster"]["entries"]]
    roster = [p for p in roster if p["slot"] != IR]
    return name, sp, check_lineup(roster, base["settings"]["rosterSettings"]["lineupSlotCounts"])


def main():
    dry = "--dry-run" in sys.argv
    if not dry and not nm.CONFIG.get("ntfy_topic"):
        sys.exit("NTFY_TOPIC isn't set, so nothing can be sent. Add it as a repository secret.")
    pages = ["qb", "ppr-rb", "ppr-wr", "ppr-te", "k", "dst"]
    fp_week = nm.fp_index([nm.fantasypros(p) for p in pages])
    if not fp_week:
        sys.exit("Couldn't load FantasyPros rankings; not sending anything.")
    fp_ros = {}  # rest-of-season ranks aren't needed for lineups
    sent = json.load(open(STATE_FILE)) if os.path.exists(STATE_FILE) else []
    current, pro_cache, failed, checked = [], {}, [], []
    for lid in nm.leagues():
        try:
            name, sp, s = league_lineup(lid, fp_week, fp_ros, pro_cache)
            checked.append(name)
        except Exception as e:
            print(f"League {lid}: {type(e).__name__}: {e}")
            failed.append(lid)
            continue
        if not s:
            continue
        k = key(lid, sp, s)
        current.append(k)
        if k in sent:
            continue
        title, body = message(name, s)
        if dry:
            print("[dry run] " + title + "\n  " + body.replace("\n", "\n  "))
        else:
            nm.send(title, body, tags="rotating_light" if s["urgent"] else "arrows_counterclockwise",
                    priority="high" if s["urgent"] else "default")
    print(f"Checked {len(checked)} league(s); {len(current)} lineup change(s) suggested right now.")
    if "--test" in sys.argv and not dry:
        nm.send("Lineup alerts are working",
                f"Checked {', '.join(checked) or 'no leagues'}. {len(current)} lineup change(s) suggested right now. "
                "You'll get a notification when a starter is ruled out or a bench player "
                "is projected higher than a starter.", tags="football")
    if not dry:
        json.dump(current, open(STATE_FILE, "w"))
    if failed:
        sys.exit(f"Couldn't check league(s) {', '.join(failed)}; see above.")


if __name__ == "__main__":
    main()
