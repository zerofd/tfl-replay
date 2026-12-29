# Live archive

Scheduled live snapshots captured by `.github/workflows/sample.yml` are stored on the orphan [`data`](../../tree/data) branch (rather than committed to `main`) so `main` keeps a clean code history.

To populate `archive/` locally with the live snapshots from the `data` branch:

```bash
git fetch origin data
git archive origin/data | tar -x -C archive
```

Or mount the `data` branch directly in a separate worktree:

```bash
git fetch origin data
git worktree add live-data origin/data
python3 tfl_replay.py coverage --archive live-data
```

Local `sample-*.json.gz` files in `archive/` and the generated `docs/live.json` are gitignored on `main`. On GitHub Pages deploys, `.github/workflows/pages.yml` checks out `data` into `archive/` and runs `python3 build_site.py` so the hosted explorer always serves the latest live snapshots alongside the frozen `../fixtures/archive-2026-12-15` fixture.
