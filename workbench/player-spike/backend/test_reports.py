#!/usr/bin/env python3
"""「這小節怪怪的」: POST /api/songs/<id>/report keeps one line per press in library/reports.jsonl.

Song titles and measures are synthetic.
"""

from __future__ import annotations

import io
import json
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock

import test_folders
from test_folders import SONG_A, SONG_B

server = test_folders.server

PRESS = {
    "measures": [50, 51, 52, 53], "measureIds": ["measure-49", "measure-50", "measure-51", "measure-52"],
    "pass": 2, "playing": True, "led": "score", "bpm": 96, "partVolume": 1, "backgroundVolume": 0.7,
}


class ReportTests(test_folders.FoldersTestCase):
    def report(self, body: Any, song_id: str = SONG_A) -> tuple[int, Any]:
        return self.post(f"/api/songs/{song_id}/report", body)

    def kept(self) -> list[dict[str, Any]]:
        """The lines as whoever maintains the site reads them."""
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/library/reports.jsonl", timeout=15) as response:
                return [json.loads(line) for line in response]
        except urllib.error.HTTPError as error:
            self.assertEqual(error.code, 404)
            error.close()
            return []

    def test_a_press_is_kept_with_the_time_the_song_and_the_build(self) -> None:
        build = self.root / "build-info.json"
        build.write_text(json.dumps({"version": "20260101T000000Z-test", "commit": "abc1234"}), encoding="utf-8")
        with mock.patch.object(server, "BUILD_INFO_FILE", build):
            status, answer = self.report({**PRESS, "title": "somebody else's", "extra": 1})
        self.assertEqual(status, 200, answer)
        (line,) = self.kept()
        self.assertEqual(line, answer)
        at = datetime.fromisoformat(line.pop("at"))
        self.assertEqual(at.utcoffset(), timedelta(0))
        self.assertLess(abs(datetime.now(timezone.utc) - at), timedelta(minutes=1))
        self.assertEqual(line, {
            **PRESS, "songId": SONG_A, "title": f"曲目 {SONG_A[:4]}",
            "appVersion": "20260101T000000Z-test", "appCommit": "abc1234",
        })

    def test_later_presses_come_after_the_earlier_ones(self) -> None:
        for song_id, measures in ((SONG_A, [1]), (SONG_B, [7, 8]), (SONG_A, [1])):
            self.assertEqual(self.report({"measures": measures}, song_id)[0], 200)
        self.assertEqual([(line["songId"], line["measures"]) for line in self.kept()],
                         [(SONG_A, [1]), (SONG_B, [7, 8]), (SONG_A, [1])])

    def test_what_is_not_a_short_list_of_bar_numbers_is_refused_and_not_kept(self) -> None:
        for body in (
            {}, {"measures": None}, {"measures": []}, {"measures": 5}, {"measures": "5"}, {"measures": {"5": 5}},
            {"measures": ["5"]}, {"measures": [5, None]}, {"measures": [True]}, {"measures": [5.5]}, {"measures": [-1]},
            {"measures": list(range(1, 102))}, [5],
        ):
            with self.subTest(body=str(body)[:60]):
                status, answer = self.report(body)
                self.assertEqual(status, 400)
                self.assertTrue(answer["error"])
        self.assertEqual(self.kept(), [])
        self.assertEqual(self.report({"measures": [0]})[0], 200, "a pickup bar is number 0")

    def test_a_song_that_is_not_there_and_a_device_that_may_not_write_are_refused(self) -> None:
        self.assertEqual(self.report(PRESS, "cccccccccccccccc")[0], 404)
        with mock.patch.object(server.PracticeHandler, "has_library_access", return_value=False):
            self.assertEqual(self.report(PRESS)[0], 403)
        self.assertFalse((self.library / "reports.jsonl").exists())

    def test_presses_at_the_same_moment_each_keep_a_line_of_their_own(self) -> None:
        class DiskThatTakesALineInTwoGoes(io.FileIO):
            def write(self, data: bytes) -> int:
                half = len(data) // 2
                super().write(data[:half])
                time.sleep(.005)
                return half + super().write(data[half:])

        ordinary_open = Path.open

        def slow_open(path: Path, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
            if path.name == "reports.jsonl" and "a" in mode:
                return DiskThatTakesALineInTwoGoes(path, "ab")
            return ordinary_open(path, mode, *args, **kwargs)

        with mock.patch.object(Path, "open", slow_open), ThreadPoolExecutor(12) as pool:
            statuses = [status for status, _ in pool.map(lambda number: self.report({"measures": [number]}), range(1, 25))]
        self.assertEqual(set(statuses), {200})
        self.assertEqual(sorted(line["measures"] for line in self.kept()), [[number] for number in range(1, 25)])

    def test_a_list_that_cannot_be_written_is_not_called_kept(self) -> None:
        (self.library / "reports.jsonl").mkdir()
        self.assertEqual(self.report(PRESS)[0], 400)


if __name__ == "__main__":
    unittest.main()
