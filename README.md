# tfl-replay

[![CI](https://github.com/zerofd/tfl-replay/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/zerofd/tfl-replay/actions/workflows/tests.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

TfL's disruption API only tells you what is closed right now. `tfl-replay` archives TfL's five disruption feeds (plus the structured `Disruptions/Lifts/` feed) so you can replay what the API reported about any station at a chosen timestamp and flag where concurrent step-free notices contradicted each other.

[Open the interactive archive explorer](https://zerofd.github.io/tfl-replay/) (includes both the verified Dec 15–18 conflict fixture and the continuously updating live archive)

![Archive explorer showing the Liverpool Street conflict](docs/screenshot.png)

## Quick Start

Requires Python 3.11+ (standard library only, zero runtime dependencies).

```bash
# Install editable CLI entrypoint (optional — scripts also run directly)
pip install -e .
tfl-replay --help

# Replay one station at a cutoff (uses the latest snapshot at or before it)
tfl-replay replay "Liverpool Street" --at 2026-12-16T23:10:00Z

# Scan the bundled fixture or live archive for contradictory step-free notices
tfl-replay conflicts
tfl-replay conflicts --archive archive

# Inspect archive coverage, cadence gaps, and failed feeds
tfl-replay coverage
tfl-replay coverage --archive archive

# Observed step-free outage slots per station (never extrapolated across gaps)
tfl-replay ledger
tfl-replay ledger --archive archive

# Capture one live snapshot into archive/ (5 disruption feeds + Disruptions/Lifts)
tfl-replay sample --archive archive
```

All commands also run directly without installation via `python3 tfl_replay.py <subcommand>`. `--json` works with `replay`, `conflicts`, `coverage`, and `ledger`. Read commands default to the frozen fixture in `fixtures/archive-2026-12-15`. Scheduled live snapshots are stored on the orphan `data` branch to keep `main` history clean — fetch them locally with `git fetch origin data && git archive origin/data | tar -x -C archive`, then pass `--archive archive`. `sample` defaults to `archive/`.

## Benchmarks & Archive Coverage

`tfl-replay` maintains two archives side by side in the repo and web explorer:

1. **Bundled Fixture (`fixtures/archive-2026-12-15`)** — Frozen 198-snapshot capture (`2026-12-15T23:30Z` to `2026-12-18T00:45Z`, uniform 15-minute cadence across Tube, Overground, Elizabeth line, DLR, and National Rail). Kept pinned as the explorer's primary view and test baseline so documented findings remain reproducible.
2. **Live Scheduled Archive (`data` branch)** — Continuously appended from `2026-12-18` onward on the orphan `data` branch by `.github/workflows/sample.yml` (including TfL's structured `Disruptions/Lifts/` feed) so automated snapshot commits never clutter `main`. Surfaced in the explorer via the live archive status panel and interactive dataset switcher (`docs/live.json`, automatically rebuilt from `data` and redeployed to GitHub Pages after each scheduled capture).

| Metric | Bundled Fixture (`fixtures/archive-2026-12-15`) | Live Archive (`data` branch) |
|---|---:|---:|
| Cadence & window | `198` snapshots (`15–18 Dec 2026`, 0 gaps) | Ongoing since `18 Dec 2026` (throttled cron) |
| Complete 5-feed snapshots | `167 / 198` (`31` missing/failed incl. `040–048` & `076`) | Disclosed live in explorer & `coverage --archive archive` |
| Structured `Disruptions/Lifts/` feed | Not yet enabled (`0`) | Captured alongside the 5 disruption feeds |
| Stations with step-free unavailability notices | `46` | Updated on every scheduled run (`ledger --archive archive`) |
| Contradictory step-free notice episodes | `2` (`London Bridge`, `Liverpool Street`) | Scanned on every run (`conflicts --archive archive`) |

Two real step-free contradictions surfaced in the bundled Dec 15–18 fixture:

- **London Bridge, `2026-12-15T23:30Z` – `2026-12-16T06:30Z` (29 samples, slots `000–028`).** One notice directs passengers to Borough High Street for the Northern line after a Jubilee line lift fault. A concurrent notice states Borough High Street and Northern line step-free access are unavailable and directs passengers to the National Rail concourse for the Jubilee line. At slot `029`, the Jubilee notice was rewritten and the contradiction cleared.
- **Liverpool Street, `2026-12-16T23:00Z` – `2026-12-17T00:30Z` (7 samples, slots `094–100`).** One notice states step-free entry is available via Broadgate with an alternative lift in the Broadgate shops. A concurrent notice states step-free access via the Broadgate entrance and National Rail concourse is unavailable due to a faulty lift and directs passengers to Moorgate. The pair is absent at slots `093` and `101`.

Additional Liverpool Street / Broadgate step-free contradictions have also recurred in the live `data` branch archive and are inspectable directly in the explorer's **Live scheduled archive** tab.

## How It Works

Each snapshot is a gzipped JSON file:

```json
{
  "at": "2026-12-16T23:00:00.545477+00:00",
  "feeds": {
    "tube": {
      "date": "...",
      "rows": [
        {"commonName": "...", "description": "...", "fromDate": "...", "toDate": "..."}
      ]
    }
  },
  "errors": {"overground": "URLError"}
}
```

A row is active when `fromDate <= captured_at < toDate`. `replay` filters rows for the station and collapses consecutive snapshots into events, starting a new event whenever active notices, missing feeds, or failed feeds change, or when the archive jumps by more than 20 minutes. `requested_slot_observed` is `false` if the newest snapshot is more than 15 minutes older than the cutoff.

`conflicts` scans step-free notices per snapshot, normalizes station labels (`Underground`, `Rail`, `DLR`, `Overground`, `Elizabeth line`, `Station`, leading `London`) while keeping distinct stations separate (e.g. `Wimbledon` vs `Wimbledon Park`), deduplicates repeated notices across feeds, and pairs notices attached to the same station when one marks a location unavailable and another recommends it. New `sample` runs also capture TfL's structured `Disruptions/Lifts/` feed under an optional `"lifts"` key.

## Known Limitations

- **TfL API feed outages & partial captures:** Upstream TfL endpoints intermittently return HTTP/network errors or omit feeds (`31/198` snapshots in the bundled fixture had at least one failed feed, including the 9-snapshot outage at slots `040–048` and total failure at slot `076`). `tfl-replay` explicitly discloses missing/failed feeds and never treats an empty/failed read as "no disruption" or extrapolates across gaps.
- **Step-free notice contradictions are heuristic leads, not travel advice:** Conflict detection uses regex matching over free-text TfL disruption notices. It does not query the TfL Journey Planner, verify physical lift state on-site, or claim a route was physically impassable — treat flagged pairs as evidence to verify against live feeds.
- **GitHub Actions cron throttling in live captures:** Scheduled workflows in `.github/workflows/sample.yml` request 15-minute intervals, but GitHub Actions throttles cron triggers under load into multi-hour gaps. Always inspect live cadence with `git fetch origin data && git archive origin/data | tar -x -C archive && tfl-replay coverage --archive archive` rather than assuming uniform 15-minute spacing.
- **Public feeds vs internal maintenance logs:** `ledger` counts only observed public unavailability notices (and optional structured lift rows); internal TfL lift maintenance logs are a separate dataset typically disclosed via FOI.

## Explorer & Development

The static explorer lives in `docs/` and is published via GitHub Pages. Rebuild both explorer datasets (`docs/data.json` from the frozen fixture and `docs/live.json` from `archive/`) and run the test suite with:

```bash
# Optional: populate archive/ from the live data branch first
git fetch origin data && git archive origin/data | tar -x -C archive
python3 build_site.py
python3 -m unittest -v
```

`docs/data.json` is committed on `main` so the fixture view loads with zero build step; `docs/live.json` is generated from the `data` branch at deploy time (and gitignored on `main`). `.github/workflows/tests.yml` runs the full suite across Python 3.11–3.14 and fails if `docs/data.json` drifts from a fresh `build_site.py` run. When `.github/workflows/sample.yml` captures a new snapshot onto the `data` branch, `.github/workflows/pages.yml` runs automatically via `workflow_run`, checks out `data` into `archive/`, rebuilds `docs/live.json`, and redeploys GitHub Pages.

## Data Attribution & License

Feed data from Transport for London via `api.tfl.gov.uk`. Powered by TfL Open Data. Contains OS data © Crown copyright and database rights 2016.

MIT — see [`LICENSE`](LICENSE).
