# Team HQ

Colter's personal fantasy dashboard (start/sit, waivers, recommended moves, team rankings) for his ESPN
leagues, using FantasyPros projections. Served by GitHub Pages from this repo's root.

- `index.html`, `app.js`, `style.css`: the page. It reads `data/snapshot.json`.
- **Refresh Team HQ data** (`.github/workflows/team-snapshot.yml`): rebuilds `data/snapshot.json` every
  30 minutes with `scripts/team_snapshot.py`. Run it from the Actions tab for fresh data.
- **Free agent alerts** (`.github/workflows/moves-alert.yml`): hourly; sends a phone push via ntfy when a
  green free-agent move appears (`scripts/notify_moves.py`).

Secrets: `ESPN_S2`, `SWID` (ESPN cookies), `NTFY_TOPIC` (the ntfy topic your phone subscribes to).
The cookies are never written to the page or the snapshot.
