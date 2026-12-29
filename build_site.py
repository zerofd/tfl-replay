"""Build docs/data.json (frozen fixture) and docs/live.json (live archive)."""
import json
import re
from pathlib import Path

from tfl_replay import (
    ATTRIBUTION,
    BUNDLED_ARCHIVE,
    GAP,
    LIVE_ARCHIVE,
    MODES,
    _active_rows,
    _same_station,
    coverage,
    find_conflicts,
    load_archive,
    step_free_ledger,
)

HERE = Path(__file__).resolve().parent
OUT = HERE / "docs" / "data.json"
LIVE_OUT = HERE / "docs" / "live.json"
LIVE_REPLAY_LIMIT = 200
LIVE_LEDGER_TOP = 10
SUFFIX_RE = re.compile(
    r"\s+(?:(?:underground|rail|dlr|overground|elizabeth line)\s+)?station$", re.I
)


def _display(name):
    return SUFFIX_RE.sub("", name).strip() or name


def _station_groups(names):
    names = sorted(names)
    parent = list(range(len(names)))

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    for left in range(len(names)):
        for right in range(left + 1, len(names)):
            if _same_station({names[left]}, {names[right]}):
                parent[find(left)] = find(right)

    grouped = {}
    for index, name in enumerate(names):
        grouped.setdefault(find(index), []).append(name)

    groups = []
    used = set()
    for labels in grouped.values():
        display = min(
            (_display(label) for label in labels),
            key=lambda value: (len(value), value),
        )
        if display in used:
            raise ValueError(f"duplicate station display name: {display}")
        used.add(display)
        groups.append({"name": display, "labels": sorted(labels)})
    groups.sort(key=lambda item: item["name"].casefold())
    return groups


def _collect_active(frames):
    texts = []
    text_ids = {}

    def text_id(text):
        if text not in text_ids:
            text_ids[text] = len(texts)
            texts.append(text)
        return text_ids[text]

    active_by_frame = []
    names = set()
    for item in frames:
        by_label = {}
        for mode, common, text in _active_rows(item, None):
            names.add(common)
            by_label.setdefault(common, []).append([mode, common, text_id(text)])
        active_by_frame.append(by_label)
    return active_by_frame, texts, names


def _frame_rows(frames):
    rows = []
    for item in frames:
        frame = item["frame"]
        rows.append({
            "at": item["captured"].isoformat(),
            "source": item["path"].name,
            "missing": sorted(set(MODES) - set(frame["feeds"])),
            "failed": sorted(frame.get("errors", {})),
        })
    return rows


def _station_events(group, frames, active_by_frame, frame_rows):
    events = []
    previous = None
    for index, item in enumerate(frames):
        notices = sorted(
            notice
            for label in group["labels"]
            for notice in active_by_frame[index].get(label, [])
        )
        row = frame_rows[index]
        state = (tuple(notices), tuple(row["missing"]), tuple(row["failed"]))
        gap = previous is not None and item["captured"] - previous > GAP
        if not events or gap or state != events[-1]["state"]:
            events.append({
                "from": index,
                "to": index,
                "samples": 0,
                "notices": [list(notice) for notice in notices],
                "missing": row["missing"],
                "failed": row["failed"],
                "gap_before": bool(gap),
                "state": state,
            })
        events[-1]["to"] = index
        events[-1]["samples"] += 1
        previous = item["captured"]
    for event in events:
        del event["state"]
    return events


def _build_stations(names, frames, active_by_frame, frame_rows):
    stations = []
    for group in _station_groups(names):
        events = _station_events(group, frames, active_by_frame, frame_rows)
        stations.append({**group, "events": events, "conflict_ids": []})
    return stations


def _episode_station(stations, labels):
    label_set = set(labels)
    matches = [
        group for group in stations
        if set(group["labels"]) & label_set
    ]
    return max(
        matches,
        key=lambda group: (len(set(group["labels"]) & label_set), group["name"]),
        default=None,
    )


def _build_episodes(root, frames, stations):
    by_time = {item["captured"].isoformat(): index for index, item in enumerate(frames)}
    episodes = []
    for episode in find_conflicts(root)["episodes"]:
        replay_station = _episode_station(stations, episode["stations"])
        episodes.append({
            **episode,
            "from_index": by_time[episode["first_observed"]],
            "to_index": by_time[episode["last_observed"]],
            "replay_station": replay_station["name"] if replay_station else None,
        })
    for index, episode in enumerate(episodes):
        for station in stations:
            if set(station["labels"]) & set(episode["stations"]):
                station["conflict_ids"].append(index)
    return episodes


def build_data(root=BUNDLED_ARCHIVE):
    frames = load_archive(root)
    if not frames:
        raise ValueError("archive has no snapshots")

    active_by_frame, texts, names = _collect_active(frames)
    frame_rows = _frame_rows(frames)
    stations = _build_stations(names, frames, active_by_frame, frame_rows)
    episodes = _build_episodes(root, frames, stations)
    cover = coverage(root)
    return {
        "meta": {
            "snapshots": cover["snapshots"],
            "first": cover["first"],
            "last": cover["last"],
            "interval_minutes": cover["interval_minutes"],
            "missing_snapshots": cover["snapshots_with_missing_feeds"],
            "failed_snapshots": cover["snapshots_with_failed_feeds"],
            "gaps": cover["missing"],
            "modes": list(MODES),
            "attribution": ATTRIBUTION,
        },
        "frames": frame_rows,
        "texts": texts,
        "stations": stations,
        "episodes": episodes,
    }


def _live_frame_rows(window, prior_captured):
    rows = []
    previous = prior_captured
    for item in window:
        frame = item["frame"]
        gap_before = previous is not None and item["captured"] - previous > GAP
        rows.append({
            "at": item["captured"].isoformat(),
            "source": item["path"].name,
            "missing": sorted(set(MODES) - set(frame["feeds"])),
            "failed": sorted(frame.get("errors", {})),
            "lifts": isinstance(frame.get("lifts"), dict),
            "gap_before": bool(gap_before),
        })
        previous = item["captured"]
    return rows


def _compact_frame_notices(active_by_frame, stations):
    mode_to_index = {mode: index for index, mode in enumerate(MODES)}
    label_lookup = {
        label: (station_idx, label_idx)
        for station_idx, station in enumerate(stations)
        for label_idx, label in enumerate(station["labels"])
    }
    compact = []
    for by_label in active_by_frame:
        rows = []
        for label, notices in by_label.items():
            station_idx, label_idx = label_lookup[label]
            for mode, _common, text_id in notices:
                rows.append([station_idx, mode_to_index[mode], label_idx, text_id])
        rows.sort()
        compact.append(rows)
    return compact


def build_live_data(root=LIVE_ARCHIVE, replay_limit=LIVE_REPLAY_LIMIT):
    """Build compact live-archive summary and rolling replay dataset."""
    frames = load_archive(root)
    cover = coverage(root)
    ledger = step_free_ledger(root)
    raw_episodes = find_conflicts(root)["episodes"]

    if not frames:
        return {
            "meta": {
                "snapshots": 0,
                "first": None,
                "last": None,
                "interval_minutes": cover["interval_minutes"],
                "complete_snapshots": 0,
                "missing_snapshots": 0,
                "failed_snapshots": 0,
                "lifts_snapshots": 0,
                "gap_count": 0,
                "total_episodes": 0,
                "stations_with_outages": 0,
                "replay_snapshots": 0,
                "replay_first": None,
                "replay_last": None,
                "replay_limit": replay_limit,
                "modes": list(MODES),
                "attribution": ATTRIBUTION,
            },
            "frames": [],
            "texts": [],
            "stations": [],
            "frame_notices": [],
            "episodes": [],
            "ledger_top": [],
        }

    if replay_limit is not None and len(frames) > replay_limit:
        offset = len(frames) - replay_limit
        window = frames[offset:]
        prior_captured = frames[offset - 1]["captured"]
    else:
        window = frames
        prior_captured = None

    frame_rows = _live_frame_rows(window, prior_captured)
    active_by_frame, texts, names = _collect_active(window)
    stations = [
        {**group, "conflict_ids": []}
        for group in _station_groups(names)
    ]
    frame_notices = _compact_frame_notices(active_by_frame, stations)

    by_time = {item["captured"].isoformat(): index for index, item in enumerate(window)}
    episodes = []
    for episode in raw_episodes:
        from_index = by_time.get(episode["first_observed"])
        to_index = by_time.get(episode["last_observed"])
        replay_station = _episode_station(stations, episode["stations"])
        fallback_name = (
            min(
                (_display(label) for label in episode["stations"]),
                key=lambda value: (len(value), value),
            )
            if episode["stations"]
            else None
        )
        episodes.append({
            **episode,
            "from_index": from_index,
            "to_index": to_index,
            "replay_station": (
                replay_station["name"] if replay_station else fallback_name
            ),
        })
    for index, episode in enumerate(episodes):
        if episode["from_index"] is None or episode["to_index"] is None:
            continue
        for station in stations:
            if set(station["labels"]) & set(episode["stations"]):
                station["conflict_ids"].append(index)

    ledger_top = [
        {
            "station": row["station"],
            "observed_slots": row["observed_slots"],
            "fault_or_staffing_slots": row["fault_or_staffing_slots"],
            "planned_works_slots": row["planned_works_slots"],
            "structured_lift_slots": row["structured_lift_slots"],
            "conflict_episodes": row["conflict_episodes"],
            "last_observed": row["last_observed"],
        }
        for row in ledger["stations"][:LIVE_LEDGER_TOP]
    ]

    return {
        "meta": {
            "snapshots": cover["snapshots"],
            "first": cover["first"],
            "last": cover["last"],
            "interval_minutes": cover["interval_minutes"],
            "complete_snapshots": ledger["complete_snapshots"],
            "missing_snapshots": cover["snapshots_with_missing_feeds"],
            "failed_snapshots": cover["snapshots_with_failed_feeds"],
            "lifts_snapshots": ledger["snapshots_with_lifts_feed"],
            "gap_count": len(cover["missing"]),
            "total_episodes": len(episodes),
            "stations_with_outages": len(ledger["stations"]),
            "replay_snapshots": len(window),
            "replay_first": window[0]["captured"].isoformat(),
            "replay_last": window[-1]["captured"].isoformat(),
            "replay_limit": replay_limit,
            "modes": list(MODES),
            "attribution": ATTRIBUTION,
        },
        "frames": frame_rows,
        "texts": texts,
        "stations": stations,
        "frame_notices": frame_notices,
        "episodes": episodes,
        "ledger_top": ledger_top,
    }


def _write_json(path, data):
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(payload, encoding="utf-8")
    temporary.replace(path)
    return len(payload)


def main():
    fixture = build_data()
    fixture_bytes = _write_json(OUT, fixture)
    print(
        f"docs/data.json: {len(fixture['frames'])} frames, "
        f"{len(fixture['stations'])} stations, "
        f"{len(fixture['episodes'])} conflict episodes, "
        f"{fixture_bytes:,} bytes"
    )

    live = build_live_data()
    live_bytes = _write_json(LIVE_OUT, live)
    print(
        f"docs/live.json: {live['meta']['snapshots']} live snapshots "
        f"({len(live['frames'])} in replay window), "
        f"{len(live['stations'])} stations, "
        f"{len(live['episodes'])} conflict episodes, "
        f"{live_bytes:,} bytes"
    )


if __name__ == "__main__":
    main()
