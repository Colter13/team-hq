# Team HQ

Colter's personal fantasy dashboard (start/sit, waivers, recommended moves, team rankings) for his ESPN
leagues, using FantasyPros projections. Served by GitHub Pages from this repo's root.

- `index.html`, `app.js`, `style.css`: the page. It reads `data/snapshot.json`.
- **Refresh Team HQ data** (`.github/workflows/team-snapshot.yml`): rebuilds `data/snapshot.json` every
  30 minutes with `scripts/team_snapshot.py`. Run it from the Actions tab for fresh data.
- **Free agent alerts** (`.github/workflows/moves-alert.yml`): hourly; sends a phone push via ntfy when a
  green free-agent move appears, or a yellow one whose free agent would start for you this week
  (`scripts/notify_moves.py`).
- **Lineup alerts** (`.github/workflows/lineup-alert.yml`): hourly, and every 15 minutes on Sunday mornings;
  sends a phone push when you should change your lineup: a starter is ruled out (OUT, IR, suspended) or on a
  bye, or a bench player is projected higher than a starter he could replace (`scripts/notify_lineup.py`).
  Players whose games have started are never moved.

Secrets: `ESPN_S2`, `SWID` (ESPN cookies), `NTFY_TOPIC` (the ntfy topic your phone subscribes to).
The cookies are never written to the page or the snapshot.
