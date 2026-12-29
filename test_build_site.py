import gzip
import json
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

import build_site
import tfl_replay


def _write_live_frame(root, at, rows_by_mode, errors=None, lifts=None):
    feeds = {
        mode: {"date": "test", "rows": rows}
        for mode, rows in rows_by_mode.items()
    }
    frame = {"at": at.isoformat(), "feeds": feeds, "errors": errors or {}}
    if lifts is not None:
        frame["lifts"] = {"date": "test", "rows": lifts}
    path = Path(root) / f"sample-{at.strftime('%Y%m%dT%H%M%SZ')}.json.gz"
    path.write_bytes(gzip.compress(json.dumps(frame).encode()))
    return path


class BuildSiteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = build_site.build_data()
        cls.stations = {station["name"]: station for station in cls.data["stations"]}

    def test_meta_and_frames_match_fixture(self):
        meta = self.data["meta"]
        self.assertEqual(meta["snapshots"], 198)
        self.assertEqual(len(self.data["frames"]), 198)
        self.assertEqual(meta["missing_snapshots"], 31)
        self.assertEqual(meta["failed_snapshots"], 31)
        self.assertEqual(meta["interval_minutes"], 15)
        self.assertEqual(len(self.data["stations"]), 91)

    def test_station_events_cover_every_snapshot(self):
        total = len(self.data["frames"])
        text_count = len(self.data["texts"])
        for station in self.data["stations"]:
            events = station["events"]
            self.assertTrue(events, station["name"])
            self.assertEqual(events[0]["from"], 0)
            self.assertEqual(events[-1]["to"], total - 1)
            for before, after in zip(events, events[1:], strict=False):
                self.assertEqual(after["from"], before["to"] + 1)
            for event in events:
                self.assertGreaterEqual(event["samples"], 1)
                for _mode, _label, text_id in event["notices"]:
                    self.assertLess(text_id, text_count)

    def test_liverpool_street_conflict_is_linked_to_replay_state(self):
        station = self.stations["Liverpool Street"]
        self.assertEqual(station["conflict_ids"], [1])
        self.assertEqual(
            station["labels"],
            [
                "Liverpool Street",
                "Liverpool Street Underground Station",
                "London Liverpool Street Rail Station",
            ],
        )
        event = next(row for row in station["events"] if row["from"] <= 94 <= row["to"])
        self.assertTrue(event["notices"])

    def test_wimbledon_and_unrelated_neighbours_stay_separate(self):
        self.assertEqual(
            self.stations["Wimbledon"]["labels"], ["Wimbledon Underground Station"]
        )
        self.assertEqual(
            self.stations["Wimbledon Park"]["labels"],
            ["Wimbledon Park Underground Station"],
        )
        self.assertEqual(self.stations["Moorgate"]["conflict_ids"], [])

    def test_episode_windows_have_replay_stations(self):
        self.assertEqual(len(self.data["episodes"]), 2)
        for episode in self.data["episodes"]:
            self.assertIn(episode["replay_station"], self.stations)
            self.assertLessEqual(episode["from_index"], episode["to_index"])
            self.assertEqual(episode["incomplete_samples"], 0)
            self.assertTrue(episode["notices"])
            self.assertNotIn("Moorgate Underground Station", episode["stations"])


class BuildLiveSiteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.live = build_site.build_live_data()

    def _assert_live_invariants(self, dataset):
        meta = dataset["meta"]
        self.assertGreaterEqual(meta["snapshots"], 0)
        self.assertEqual(len(dataset["frames"]), meta["replay_snapshots"])
        self.assertLessEqual(meta["replay_snapshots"], build_site.LIVE_REPLAY_LIMIT)
        self.assertEqual(len(dataset["frame_notices"]), len(dataset["frames"]))
        self.assertLessEqual(meta["complete_snapshots"], meta["snapshots"])
        self.assertLessEqual(meta["lifts_snapshots"], meta["snapshots"])
        self.assertEqual(meta["total_episodes"], len(dataset["episodes"]))
        self.assertEqual(meta["modes"], list(tfl_replay.MODES))
        if meta["snapshots"] > 0:
            self.assertIsNotNone(meta["first"])
            self.assertIsNotNone(meta["last"])
            self.assertGreater(meta["replay_snapshots"], 0)

        station_count = len(dataset["stations"])
        mode_count = len(meta["modes"])
        text_count = len(dataset["texts"])
        for rows in dataset["frame_notices"]:
            for station_idx, mode_idx, label_idx, text_idx in rows:
                self.assertLess(station_idx, station_count)
                self.assertLess(mode_idx, mode_count)
                self.assertLess(label_idx, len(dataset["stations"][station_idx]["labels"]))
                self.assertLess(text_idx, text_count)

        for episode in dataset["episodes"]:
            self.assertTrue(episode["notices"])
            self.assertTrue(episode["places"])
            if episode["from_index"] is not None:
                self.assertIsNotNone(episode["to_index"])
                self.assertLessEqual(episode["from_index"], episode["to_index"])
                self.assertLess(episode["to_index"], len(dataset["frames"]))

    def test_live_archive_invariants(self):
        self._assert_live_invariants(self.live)

    def test_live_builder_on_bundled_fixture(self):
        dataset = build_site.build_live_data(tfl_replay.BUNDLED_ARCHIVE)
        self._assert_live_invariants(dataset)
        self.assertEqual(dataset["meta"]["snapshots"], 198)
        self.assertEqual(dataset["meta"]["replay_snapshots"], 198)
        self.assertEqual(dataset["meta"]["total_episodes"], 2)
        self.assertTrue(dataset["ledger_top"])

    def test_empty_live_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = build_site.build_live_data(Path(tmp))
        self.assertEqual(data["meta"]["snapshots"], 0)
        self.assertIsNone(data["meta"]["first"])
        self.assertIsNone(data["meta"]["last"])
        self.assertEqual(data["frames"], [])
        self.assertEqual(data["stations"], [])
        self.assertEqual(data["episodes"], [])

    def test_rolling_window_preserves_full_summary_and_conflicts(self):
        base = datetime(2026, 12, 20, 0, 0, tzinfo=UTC)
        start = base - timedelta(hours=1)
        end = base + timedelta(hours=10)
        blocked = {
            "commonName": "Alpha Station",
            "description": (
                "Alpha Station: No step free access - Step free access is not "
                "available via the North entrance due to a faulty lift."
            ),
            "fromDate": start.isoformat(),
            "toDate": end.isoformat(),
        }
        endorsed = {
            "commonName": "Alpha Underground Station",
            "description": (
                "Alpha Station: For step free access, enter via the North entrance."
            ),
            "fromDate": start.isoformat(),
            "toDate": end.isoformat(),
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            all_modes = {mode: [] for mode in tfl_replay.MODES}
            # Frame 0: conflict + lifts feed
            _write_live_frame(
                root,
                base,
                {**all_modes, "tube": [blocked, endorsed]},
                lifts=[{"stopPointName": "Alpha Station"}],
            )
            # Frame 1 (4h later): gap + quiet
            _write_live_frame(root, base + timedelta(hours=4), all_modes)
            # Frame 2 (4h15m later): no gap + lifts feed
            _write_live_frame(
                root,
                base + timedelta(hours=4, minutes=15),
                {**all_modes, "tube": [blocked]},
                lifts=[{"stopPointName": "Alpha Station"}],
            )

            full = build_site.build_live_data(root, replay_limit=10)
            self.assertEqual(full["meta"]["snapshots"], 3)
            self.assertEqual(full["meta"]["replay_snapshots"], 3)
            self.assertEqual(full["meta"]["complete_snapshots"], 3)
            self.assertEqual(full["meta"]["lifts_snapshots"], 2)
            self.assertEqual(full["meta"]["gap_count"], 1)
            self.assertEqual(full["meta"]["total_episodes"], 1)
            self.assertFalse(full["frames"][0]["gap_before"])
            self.assertTrue(full["frames"][1]["gap_before"])
            self.assertFalse(full["frames"][2]["gap_before"])
            self.assertEqual(full["episodes"][0]["from_index"], 0)
            self.assertEqual(full["episodes"][0]["to_index"], 0)

            trimmed = build_site.build_live_data(root, replay_limit=2)
            self.assertEqual(trimmed["meta"]["snapshots"], 3)
            self.assertEqual(trimmed["meta"]["replay_snapshots"], 2)
            self.assertEqual(trimmed["meta"]["total_episodes"], 1)
            self.assertTrue(trimmed["frames"][0]["gap_before"])
            self.assertIsNone(trimmed["episodes"][0]["from_index"])
            self.assertIsNone(trimmed["episodes"][0]["to_index"])


if __name__ == "__main__":
    unittest.main()
