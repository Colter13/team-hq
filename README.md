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
- **Draft Assistant** (`draft/`, linked from Team HQ): suggests your pick during a snake draft. Enter each pick
  as it happens, or turn on Mock draft to practice. Drafts are saved in the browser you use.
  - `draft/engine.js` picks by playing out the rest of the draft many times for each option and comparing your
    finished rosters. A player's value averages ESPN's projection, ESPN's draft position and FantasyPros' rank.
  - **Refresh draft board** (`.github/workflows/draft-board.yml`): daily from May through September, rebuilds
    `draft/data/board.json` with `scripts/draft_board.py`. Until ESPN publishes the next season's projections
    it's a practice board from the last finished season; once a season starts, the board is left alone.
  - `scripts/draft_backtest.mjs` checks the suggestions against what players really scored in a past season.

Secrets: `ESPN_S2`, `SWID` (ESPN cookies), `NTFY_TOPIC` (the ntfy topic your phone subscribes to).
The cookies are never written to the page or the snapshot.
