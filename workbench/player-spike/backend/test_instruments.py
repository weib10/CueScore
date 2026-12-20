#!/usr/bin/env python3
"""Instruments: the part a song is practised on.

The server's table is server.INSTRUMENTS; the player keeps the same table in
site/app/instruments.ts, and the first test fails when the two lose step.
Part names and manifests here are synthetic.
"""

from __future__ import annotations

import json
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any

# The loopback harness (a disposable library behind a real server) lives with the folder tests.
from test_folders import FoldersTestCase, server

PLAYER_INSTRUMENTS = Path(__file__).resolve().parents[1] / "site" / "app" / "instruments.ts"


class RegistryTests(unittest.TestCase):
    def test_the_player_and_the_server_know_the_same_instruments_by_the_same_names(self) -> None:
        text = PLAYER_INSTRUMENTS.read_text(encoding="utf-8")
        player = dict(re.findall(r'\bid:\s*"([^"]+)",\s*label:\s*"([^"]+)"', text))
        self.assertEqual(player, {key: value.label for key, value in server.INSTRUMENTS.items()})
        default = re.search(r'\bDEFAULT_INSTRUMENT\b[^=]*=\s*"([^"]+)"', text)
        self.assertIsNotNone(default)
        self.assertEqual(default.group(1), server.DEFAULT_INSTRUMENT)

    def test_clarinet3_is_the_default(self) -> None:
        self.assertEqual(server.DEFAULT_INSTRUMENT, "clarinet3")
        self.assertEqual(server.INSTRUMENTS["clarinet3"].label, "Clarinet 3")
        self.assertEqual(server.INSTRUMENTS["cello"].label, "大提琴")


class ManifestInstrumentTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory(prefix="clarinet-instrument-")
        self.addCleanup(temp.cleanup)
        self.project = Path(temp.name) / "synth-song"
        self.project.mkdir()

    def normalized(self, **fields: Any) -> dict[str, Any]:
        return server.normalize_manifest(self.project, {"id": "synth-song", **fields})

    def test_a_missing_unknown_or_legacy_instrument_is_clarinet3(self) -> None:
        for value in ({}, {"instrument": "B-flat Clarinet 3"}, {"instrument": "kazoo"},
                      {"instrument": None}, {"instrument": 3}, {"instrument": ["cello"]}):
            with self.subTest(value=value):
                self.assertEqual(self.normalized(**value)["instrument"], "clarinet3")
        self.assertEqual(self.normalized(instrument="cello")["instrument"], "cello")

    def test_a_legacy_clarinet_part_id_is_read_as_the_part_id(self) -> None:
        legacy = self.normalized(clarinetPartId="P3")
        self.assertEqual(legacy["partId"], "P3")
        self.assertNotIn("clarinetPartId", legacy)
        self.assertEqual(self.normalized(partId="P2", clarinetPartId="P3")["partId"], "P2")
        self.assertIsNone(self.normalized(partId=None, clarinetPartId="P3")["partId"])  # cleared on purpose
        self.assertIsNone(self.normalized()["partId"])

    def test_reading_a_legacy_manifest_never_rewrites_it(self) -> None:
        path = self.project / "manifest.json"
        path.write_text(json.dumps({
            "id": "synth-song", "title": "合成曲", "createdAt": "2026-01-01T00:00:00+00:00",
            "status": "confirmed", "musicXml": "clarinet3.musicxml", "pageUrls": [],
            "instrument": "B-flat Clarinet 3", "clarinetPartId": "P3",
        }), encoding="utf-8")
        before = path.read_bytes()
        song = server.refresh_derived_assets(self.project)
        self.assertEqual((song["instrument"], song["partId"]), ("clarinet3", "P3"))
        self.assertEqual(path.read_bytes(), before)


def parts(*names: str) -> list[dict[str, Any]]:
    return [{"id": f"P{index}", "name": name} for index, name in enumerate(names, 1)]


class OwnPartTests(unittest.TestCase):
    def test_a_cello_part_is_found_by_its_usual_names(self) -> None:
        for name in ("Violoncello", "Cello", "Cellos", "Violoncelli", "Vc.", "Vcl.", "Vlc.", "大提琴", "Violoncello 1"):
            with self.subTest(name=name):
                self.assertEqual(server.likely_own_part(parts("Flute", "Violin I", name), "cello"), "P3")

    def test_the_double_bass_is_never_the_cello(self) -> None:
        for name in ("Double Bass", "Contrabass", "Kontrabass", "Contrebasse", "Contrabbasso", "低音大提琴", "低音提琴"):
            with self.subTest(name=name):
                self.assertIsNone(server.likely_own_part(parts("Viola", name), "cello"))
        self.assertEqual(server.likely_own_part(parts("Contrabass", "Violoncello"), "cello"), "P2")

    def test_an_abbreviation_or_instrument_name_alone_is_enough(self) -> None:
        score = [{"id": "P1", "name": "Strings 3", "abbreviation": "Vc."}, {"id": "P2", "name": "Piano"}]
        self.assertEqual(server.likely_own_part(score, "cello"), "P1")
        score = [{"id": "P1", "name": "Part 4", "instrumentName": "Violoncello"}]
        self.assertEqual(server.likely_own_part(score, "cello"), "P1")

    def test_two_matching_parts_are_left_for_the_player_to_choose(self) -> None:
        self.assertIsNone(server.likely_own_part(parts("Flute", "Cello 1", "Cello 2"), "cello"))
        self.assertIsNone(server.likely_own_part(parts("Violoncello I", "Violoncello II"), "cello"))

    def test_each_instrument_finds_only_its_own_part(self) -> None:
        score = parts("Flute", "Clarinet in Bb 3", "Violoncello")
        self.assertEqual(server.likely_own_part(score, "clarinet3"), "P2")
        self.assertEqual(server.likely_own_part(score, "cello"), "P3")
        self.assertIsNone(server.likely_own_part(parts("Clarinet 3"), "cello"))
        self.assertIsNone(server.likely_own_part(parts("Cello"), "clarinet3"))


class PartSentenceTests(unittest.TestCase):
    def test_clarinet3_sentences_read_as_they_always_have(self) -> None:
        self.assertEqual(server.with_part("正在辨識{part}音符…", "clarinet3"), "正在辨識 Clarinet 3 音符…")
        self.assertEqual(server.with_part("請選擇{part}分部譜 PDF", "clarinet3"), "請選擇 Clarinet 3 分部譜 PDF")
        self.assertEqual(server.with_part("；請選擇哪一軌是{part}", "clarinet3"), "；請選擇哪一軌是 Clarinet 3")

    def test_a_chinese_name_needs_no_spaces(self) -> None:
        self.assertEqual(server.with_part("正在辨識{part}音符…", "cello"), "正在辨識大提琴音符…")
        self.assertEqual(server.with_part("{part}可先播放", "cello"), "大提琴可先播放")

    def test_recognition_progress_names_the_songs_instrument(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-instrument-") as folder:
            project = Path(folder)
            (project / "clarinet3-homr").mkdir()
            (project / "clarinet3-homr" / "page-1.musicxml").write_text("<score-partwise/>", encoding="utf-8")
            manifest = {"instrument": "cello", "pageUrls": ["pages/page-1.png", "pages/page-2.png"]}
            self.assertEqual(server.recognition_status_text(project, manifest), "正在辨識大提琴音符…2/2 頁")
            self.assertEqual(server.recognition_status_text(project, {"pageUrls": []}), "正在辨識 Clarinet 3 音符…")


class SelectPartRouteTests(FoldersTestCase):
    def test_the_own_part_is_chosen_through_select_part(self) -> None:
        song = self.library / "aaaaaaaaaaaaaaa1"
        manifest = json.loads((song / "manifest.json").read_text(encoding="utf-8"))
        manifest.update(totalMusicXml="total-score.musicxml", instrument="cello",
                        detectedParts=[{"id": "P1", "name": "Flute"}, {"id": "P2", "name": "Violoncello"}])
        (song / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        status, payload = self.post(f"/api/songs/{song.name}/select-part", {"partId": "P2"})
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["partId"], "P2")
        stored = json.loads((song / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(stored["partId"], "P2")
        self.assertNotIn("clarinetPartId", stored)
        status, payload = self.post(f"/api/songs/{song.name}/select-part", {"partId": "P9"})
        self.assertEqual(status, 400)
        self.assertIn("大提琴", payload["error"])


if __name__ == "__main__":
    unittest.main()
