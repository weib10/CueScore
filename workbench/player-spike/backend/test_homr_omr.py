#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import json
import os
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from xml.etree import ElementTree as ET


TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-homr-")
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_homr_server_under_test", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


class HomrExecutableTests(unittest.TestCase):
    def test_missing_recognizer_points_to_shared_runtime_not_a_user_home(self) -> None:
        """A deployed server must never fall back into a developer account.

        The Windows service uses its own installed runtime. If its recognizer is
        missing, returning a path under one developer's Documents directory
        can make the child Python process unavailable for the full
        recognition timeout.  The missing-path fallback therefore needs to be
        the runtime beside the deployed server, where the deployment can fix
        it and every account has the same view of it.
        """
        with (
            mock.patch.dict(os.environ, {"CLARINET_HOMR": ""}),
            mock.patch.object(Path, "is_file", return_value=False),
        ):
            executable = server.homr_executable()

        self.assertEqual(executable, server.ROOT / "homr-runtime" / "Scripts" / "homr.exe")
        self.assertTrue(executable.is_relative_to(server.ROOT))

    def test_startup_probe_turns_a_hung_runtime_into_a_clear_short_error(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-probe-") as directory:
            executable = Path(directory) / "homr"
            executable.write_text("#!/bin/zsh\n", encoding="utf-8")
            executable.chmod(0o755)
            with (
                mock.patch.object(server, "HOMR", executable),
                mock.patch.object(
                    server.subprocess,
                    "run",
                    side_effect=server.subprocess.TimeoutExpired([str(executable), "--help"], 1),
                ),
                self.assertRaisesRegex(RuntimeError, "共用辨識引擎無法啟動"),
            ):
                server.ensure_homr_ready(timeout_seconds=1, force=True)

    def test_health_keeps_the_player_available_when_only_recognition_is_missing(self) -> None:
        """The desktop launcher uses ``ok`` to decide whether port 3000 is ours.

        A missing recognizer must be reported separately; otherwise the app
        mistakes its own healthy server for an unrelated process on port 3000
        and prevents the user from playing songs that were already imported.
        """
        with (
            mock.patch.object(server, "homr_installation_status", return_value=(False, "shared")),
            mock.patch.object(server, "app_version", return_value="test-version"),
        ):
            health = server.health_payload("127.0.0.1")

        self.assertTrue(health["ok"])
        self.assertFalse(health["recognizerReady"])
        self.assertEqual(health["recognizerMode"], "shared")


def homr_page_xml(measures_xml: str) -> bytes:
    """Build a single-part score-partwise page shaped like a homr export.

    homr transcribes one image at a time, so every page it writes is a
    complete, independently-numbered score-partwise document with a single
    part -- that is what merge_homr_pages is written to stitch back together.
    """
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Clarinet</part-name></score-part></part-list>
  <part id="P1">
{measures_xml}
  </part>
</score-partwise>
""".encode("utf-8")


def note_measure(number: int, step: str, extra: str = "") -> str:
    return (
        f'<measure number="{number}">{extra}'
        f'<note><pitch><step>{step}</step><octave>4</octave></pitch><duration>1</duration></note>'
        f"</measure>"
    )


class OrderedPageFilesTests(unittest.TestCase):
    def test_sorts_pages_numerically_instead_of_lexicographically(self) -> None:
        # A plain string sort would put "page-10.png" before "page-2.png"
        # because "1" < "2" as characters, scrambling both the on-screen
        # page order and the order pages are handed to the recognizer.
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-pages-") as directory:
            pages_dir = Path(directory)
            for name in ["page-10.png", "page-2.png", "page-1.png"]:
                (pages_dir / name).write_bytes(b"")

            ordered = server.ordered_page_files(pages_dir)

            self.assertEqual(
                [path.name for path in ordered],
                ["page-1.png", "page-2.png", "page-10.png"],
            )


class ParseStaffBoxesTests(unittest.TestCase):
    def test_converts_centre_and_size_rows_into_edge_coordinates(self) -> None:
        # "class centre-x centre-y width height" is homr's row shape; the
        # player needs left/right/top/bottom rectangles, not centres, so the
        # conversion arithmetic itself is the thing worth pinning down.
        boxes = server.parse_staff_boxes("staff 0.5 0.4 0.3 0.2\n")

        self.assertEqual(len(boxes), 1)
        box = boxes[0]
        self.assertAlmostEqual(box["left"], 0.35)
        self.assertAlmostEqual(box["right"], 0.65)
        self.assertAlmostEqual(box["top"], 0.3)
        self.assertAlmostEqual(box["bottom"], 0.5)

    def test_clamps_edges_that_fall_outside_the_normalized_image(self) -> None:
        # A staff box detected near an edge can have centre +/- half-width
        # land below 0 or above 1; those need clamping or downstream code
        # that assumes a 0..1 image fraction would get a nonsensical rect.
        boxes = server.parse_staff_boxes(
            "staff 0.05 0.5 0.3 0.2\n"
            "staff 0.95 0.5 0.3 0.2\n"
        )
        boxes.sort(key=lambda box: box["left"])

        self.assertAlmostEqual(boxes[0]["left"], 0.0)
        self.assertAlmostEqual(boxes[1]["right"], 1.0)

    def test_skips_short_unparsable_and_non_positive_size_rows(self) -> None:
        # --write-staff-positions output can contain header/blank lines and,
        # in principle, degenerate detections; any of those turning into a
        # zero-area or nonsensical box would misplace a highlight rectangle.
        text = "\n".join([
            "staff 0.1 0.2",                 # too few fields (< 5)
            "staff a b c d",                 # non-numeric fields
            "staff 0.5 0.5 0 0.2",            # zero width
            "staff 0.5 0.5 0.3 0",            # zero height
            "staff 0.5 0.5 -0.1 0.2",         # negative width
            "staff 0.5 0.5 0.3 -0.1",         # negative height
            "staff 0.5 0.5 0.3 0.2",          # the one well-formed row
        ])

        boxes = server.parse_staff_boxes(text)

        self.assertEqual(len(boxes), 1)

    def test_sorts_results_top_to_bottom_regardless_of_input_order(self) -> None:
        # homr's systems are read top to bottom on the page, so callers rely
        # on parse_staff_boxes to return that order even if the underlying
        # detector emitted rows in a different sequence.
        text = "\n".join([
            "staff 0.5 0.8 0.3 0.1",  # bottom-most system, listed first
            "staff 0.5 0.1 0.3 0.1",  # top-most system, listed last
            "staff 0.5 0.5 0.3 0.1",  # middle system
        ])

        boxes = server.parse_staff_boxes(text)

        tops = [box["top"] for box in boxes]
        self.assertEqual(tops, sorted(tops))
        self.assertAlmostEqual(tops[0], 0.05)


class MergeHomrPagesTests(unittest.TestCase):
    def test_raises_runtime_error_when_no_pages_were_produced(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-merge-") as directory:
            output_path = Path(directory) / "merged.musicxml"

            with self.assertRaises(RuntimeError):
                server.merge_homr_pages([], output_path)

    def test_folds_structure_only_phantom_measures_into_the_first_real_measure(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-merge-") as directory:
            work = Path(directory)
            page = work / "page-1.musicxml"
            page.write_bytes(homr_page_xml(
                '<measure number="1"><attributes><divisions>1</divisions>'
                '<time><beats>4</beats><beat-type>4</beat-type></time></attributes></measure>'
                '<measure number="2"><barline location="left"><repeat direction="forward"/>'
                '</barline></measure>'
                + note_measure(3, "C")
            ))

            merged, pages = server.merge_homr_pages([page], work / "merged.musicxml")[:2]

            part = next(item for item in merged if server._local_name(item) == "part")
            measures = [item for item in part if server._local_name(item) == "measure"]
            self.assertEqual(len(measures), 1)
            self.assertEqual(len(pages[0][0]), 1)
            self.assertEqual(
                [server._local_name(item) for item in measures[0]],
                ["attributes", "barline", "note"],
            )

    def test_keeps_a_real_rest_measure(self) -> None:
        rest = ET.fromstring(
            '<measure><note><rest/><duration>4</duration></note></measure>'
        )
        note = ET.fromstring(
            '<measure><note><pitch><step>C</step><octave>4</octave></pitch>'
            '<duration>4</duration></note></measure>'
        )
        pages = [[[rest, note]]]

        repaired = server.coalesce_nonmusical_measures(pages)

        self.assertEqual(repaired, 0)
        self.assertEqual(pages, [[[rest, note]]])

    def test_joins_pages_into_one_continuously_numbered_multi_system_score(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-merge-") as directory:
            work = Path(directory)
            # Page 1: a single system of two measures, both restarting the
            # homr per-image measure count at 1 -- exactly what homr emits
            # for every page since it only ever sees one image at a time.
            page1 = work / "page-1.musicxml"
            page1.write_bytes(homr_page_xml(
                note_measure(1, "C") + note_measure(2, "D")
            ))
            # Page 2: two systems. The third measure carries homr's own
            # new-system print, which is how homr_page_systems (used
            # internally) is expected to detect a system break.
            page2 = work / "page-2.musicxml"
            page2.write_bytes(homr_page_xml(
                note_measure(1, "E")
                + note_measure(2, "F")
                + note_measure(3, "G", extra='<print new-system="yes"/>')
            ))
            output_path = work / "merged.musicxml"

            merged, pages = server.merge_homr_pages([page1, page2], output_path)[:2]

            part = next(item for item in merged if server._local_name(item) == "part")
            measures = [item for item in part if server._local_name(item) == "measure"]
            steps = [
                next(node.text for node in measure.iter() if server._local_name(node) == "step")
                for measure in measures
            ]
            # Numbering must run 1..5 across both pages rather than
            # restarting at page 2, otherwise the player's measure lookup
            # collides between pages.
            self.assertEqual(steps, ["C", "D", "E", "F", "G"])
            self.assertEqual(
                [measure.attrib.get("number") for measure in measures],
                ["1", "2", "3", "4", "5"],
            )

            # Every measure needs a width attribute: songParser only creates
            # a distinct layout box for a measure that carries one, and homr
            # never writes one itself, so a missing width collapses that
            # measure's highlight into whichever measure precedes it.
            for measure in measures:
                width = measure.attrib.get("width")
                self.assertIsNotNone(width)
                self.assertGreater(float(width), 0)

            def print_attrib(measure: ET.Element) -> dict[str, str] | None:
                child = next((c for c in measure if server._local_name(c) == "print"), None)
                return None if child is None else child.attrib

            # Page 1's first measure must NOT be marked as a page break --
            # only page boundaries after the first page are page turns.
            self.assertIsNone(print_attrib(measures[0]))
            # Page 2's first measure (index 2, "E") must start a new
            # printed page and system so the viewer turns the page there.
            page2_first_print = print_attrib(measures[2])
            self.assertEqual(page2_first_print, {"new-page": "yes", "new-system": "yes"})

            # Returned page/system grouping: page 0 has one system of two
            # measures; page 1 has two systems (2 measures, then 1).
            self.assertEqual([len(system) for system in pages[0]], [2])
            self.assertEqual([len(system) for system in pages[1]], [2, 1])


def full_bar(number: int, duration: int, attributes: str = "") -> str:
    """A measure holding one rest note of the given duration in units."""
    return (
        f'<measure number="{number}">{attributes}'
        f'<note><rest/><duration>{duration}</duration></note>'
        f"</measure>"
    )


def meter_attributes(divisions: int | None = None, beats: int | None = None, beat_type: int = 4) -> str:
    parts = ""
    if divisions is not None:
        parts += f"<divisions>{divisions}</divisions>"
    if beats is not None:
        parts += f"<time><beats>{beats}</beats><beat-type>{beat_type}</beat-type></time>"
    return f"<attributes>{parts}</attributes>" if parts else ""


def multirest_marker(number: int, value: int) -> str:
    """homr's multi-measure-rest export: measure-style only, no note at all."""
    return (
        f'<measure number="{number}"><attributes><measure-style>'
        f"<multiple-rest>{value}</multiple-rest></measure-style></attributes></measure>"
    )


class MergeMeterGuardTests(unittest.TestCase):
    """Guards in the deployed merge that keep correct bars and meters intact.

    Found on real Clarinet 3 parts (11-24): a 2/4 passage read under 4/4 had
    every pair of correct bars joined into one, and homr 0.7.1 invents a time
    signature at the top of a later page when none is printed there.
    """

    def merge(self, *page_bodies: str) -> ET.Element:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-guard-") as directory:
            work = Path(directory)
            paths = []
            for index, body in enumerate(page_bodies):
                page = work / f"page-{index + 1}.musicxml"
                page.write_bytes(homr_page_xml(body))
                paths.append(page)
            return server.merge_homr_pages(paths, work / "merged.musicxml")[0]

    def measures(self, merged: ET.Element) -> list[ET.Element]:
        part = next(item for item in merged if server._local_name(item) == "part")
        return [item for item in part if server._local_name(item) == "measure"]

    def meters(self, merged: ET.Element) -> list[tuple[int, str]]:
        found = []
        for index, measure in enumerate(self.measures(merged), start=1):
            time = next((node for node in measure.iter() if server._local_name(node) == "time"), None)
            if time is not None:
                found.append((index, f"{time.findtext('beats')}/{time.findtext('beat-type')}"))
        return found

    def test_a_run_of_short_bars_is_not_joined_in_pairs(self) -> None:
        # Six 2/4 bars under a declared 4/4: the meter is wrong, not the barlines.
        body = "".join(full_bar(n, 2, meter_attributes(1, 4) if n == 1 else "") for n in range(1, 7))
        self.assertEqual(len(self.measures(self.merge(body))), 6)

    def test_an_isolated_split_bar_between_full_bars_is_still_joined(self) -> None:
        durations = [4, 4, 1, 3, 4, 4]
        body = "".join(
            full_bar(n, duration, meter_attributes(1, 4) if n == 1 else "")
            for n, duration in enumerate(durations, start=1)
        )
        self.assertEqual(len(self.measures(self.merge(body))), 5)

    def test_the_meter_carries_over_to_a_page_that_does_not_restate_it(self) -> None:
        page1 = "".join(full_bar(n, 2, meter_attributes(1, 2) if n == 1 else "") for n in range(1, 4))
        page2 = "".join(full_bar(n, 2, meter_attributes(1) if n == 1 else "") for n in range(1, 5))
        self.assertEqual(len(self.measures(self.merge(page1, page2))), 7)

    def test_an_equal_length_meter_at_a_page_turn_is_dropped(self) -> None:
        # 2/2 on page 1; homr restates the page-2 bars as 4/4.
        page1 = "".join(full_bar(n, 4, meter_attributes(1, 2, 2) if n == 1 else "") for n in range(1, 4))
        page2 = "".join(full_bar(n, 4, meter_attributes(1, 4) if n == 1 else "") for n in range(1, 4))
        self.assertEqual(self.meters(self.merge(page1, page2)), [(1, "2/2")])

    def test_a_page_meter_its_bars_contradict_is_dropped(self) -> None:
        # Page 2 is headed 3/4 but its bars hold four beats like page 1's 4/4.
        page1 = "".join(full_bar(n, 4, meter_attributes(1, 4) if n == 1 else "") for n in range(1, 4))
        page2 = "".join(full_bar(n, 4, meter_attributes(1, 3) if n == 1 else "") for n in range(1, 4))
        self.assertEqual(self.meters(self.merge(page1, page2)), [(1, "4/4")])

    def test_a_printed_meter_change_at_a_page_turn_stays(self) -> None:
        page1 = "".join(full_bar(n, 4, meter_attributes(1, 4) if n == 1 else "") for n in range(1, 4))
        page2 = "".join(full_bar(n, 3, meter_attributes(1, 3) if n == 1 else "") for n in range(1, 4))
        self.assertEqual(self.meters(self.merge(page1, page2)), [(1, "4/4"), (4, "3/4")])

    def test_only_the_first_system_decides_a_page_meter(self) -> None:
        # Page 2 starts in 3/4 (first system); a later 4/4 the recognizer missed
        # must not overrule the printed 3/4 at the top.
        page1 = "".join(full_bar(n, 4, meter_attributes(1, 4) if n == 1 else "") for n in range(1, 3))
        page2 = (
            "".join(full_bar(n, 3, meter_attributes(1, 3) if n == 1 else "") for n in range(1, 3))
            + full_bar(3, 4, '<print new-system="yes"/>')
            + "".join(full_bar(n, 4) for n in range(4, 9))
        )
        self.assertEqual(self.meters(self.merge(page1, page2)), [(1, "4/4"), (3, "3/4")])


@unittest.skipUnless(hasattr(server, "rewrite_declared_meter"), "Feature is not part of this deployed core version")
class MeterProtectionTests(unittest.TestCase):
    """The repairs must trust the music over a wrong or defaulted meter.

    On a real 2/4 part, resetting the meter to 4/4 at a page boundary let
    repair_split_measures join 46 pairs of correct bars (170 recognised
    measures became 121). These are the regression fixtures for that class of
    destruction.
    """

    def merge(self, *page_bodies: str) -> tuple[ET.Element, list, dict]:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-meter-") as directory:
            work = Path(directory)
            paths = []
            for index, body in enumerate(page_bodies):
                page = work / f"page-{index + 1}.musicxml"
                page.write_bytes(homr_page_xml(body))
                paths.append(page)
            return server.merge_homr_pages(paths, work / "merged.musicxml")

    def count_measures(self, merged: ET.Element) -> int:
        part = next(item for item in merged if server._local_name(item) == "part")
        return sum(1 for item in part if server._local_name(item) == "measure")

    def test_meter_carries_across_pages_so_correct_bars_stay_apart(self) -> None:
        # Page 1 declares 2/4. Page 2 declares only new divisions -- exactly
        # what homr emits -- and its bars are full 2/4 bars at the new
        # resolution. A per-page 4/4 default would join every pair.
        page1 = "".join(
            full_bar(n, 8, meter_attributes(4, 2) if n == 1 else "") for n in range(1, 5)
        )
        page2 = "".join(
            full_bar(n, 24, meter_attributes(12) if n == 1 else "") for n in range(1, 5)
        )
        merged, _pages, report = self.merge(page1, page2)

        self.assertEqual(self.count_measures(merged), 8)
        self.assertEqual(report["repairedSplitMeasures"], 0)
        self.assertEqual(report["meterAudit"]["offMeter"], [])

    def test_uncorroborated_default_meter_never_joins_bars(self) -> None:
        # No time signature anywhere: the 4/4 default is a guess, and the
        # music says two quarters per bar. Joining pairs here destroyed real
        # measures; now the segment is flagged instead.
        body = "".join(
            full_bar(n, 4, meter_attributes(2) if n == 1 else "") for n in range(1, 7)
        )
        merged, _pages, report = self.merge(body)

        self.assertEqual(self.count_measures(merged), 6)
        self.assertEqual(report["repairedSplitMeasures"], 0)
        self.assertEqual(len(report["meterAudit"]["unverifiedSegments"]), 1)
        self.assertIn("meter-unverified", [item["code"] for item in report["warnings"]])

    def test_a_genuine_split_bar_is_still_joined_when_the_meter_is_corroborated(self) -> None:
        durations = [4, 4, 4, 4, 2, 2]
        body = "".join(
            full_bar(n, duration, meter_attributes(1, 4) if n == 1 else "")
            for n, duration in enumerate(durations, start=1)
        )
        merged, _pages, report = self.merge(body)

        self.assertEqual(self.count_measures(merged), 5)
        self.assertEqual(report["repairedSplitMeasures"], 1)

    def test_a_contradicted_numerator_is_rewritten_to_what_the_music_says(self) -> None:
        # homr's vocabulary keeps only the beat-type, so a 3/4 section is
        # declared as 4/4 while every bar holds three beats.
        body = "".join(
            full_bar(n, 12, meter_attributes(4, 4) if n == 1 else "") for n in range(1, 6)
        )
        merged, _pages, report = self.merge(body)

        self.assertEqual(
            [(item["declared"], item["corrected"]) for item in report["meterRewrites"]],
            [("4/4", "3/4")],
        )
        beats = next(node for node in merged.iter() if server._local_name(node) == "beats")
        self.assertEqual(beats.text, "3")
        self.assertEqual(self.count_measures(merged), 5)
        self.assertEqual(report["repairedSplitMeasures"], 0)
        self.assertEqual(report["meterAudit"]["unverifiedSegments"], [])

    def test_a_bar_off_its_corroborated_meter_is_reported_for_review(self) -> None:
        durations = [4, 4, 4, 4, 2]
        body = "".join(
            full_bar(n, duration, meter_attributes(1, 4) if n == 1 else "")
            for n, duration in enumerate(durations, start=1)
        )
        _merged, _pages, report = self.merge(body)

        self.assertEqual(report["meterAudit"]["offMeter"], ["5"])
        self.assertIn("off-meter-measures", [item["code"] for item in report["warnings"]])


@unittest.skipUnless(hasattr(server, "expand_multirest_measures"), "Feature is not part of this deployed core version")
class MultirestExpansionTests(unittest.TestCase):
    def test_a_printed_multirest_becomes_its_sounding_bars(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-multirest-") as directory:
            work = Path(directory)
            page = work / "page-1.musicxml"
            page.write_bytes(homr_page_xml(
                full_bar(1, 4, meter_attributes(2, 2))
                + multirest_marker(2, 3)
                + full_bar(3, 4)
            ))

            merged, pages, report = server.merge_homr_pages([page], work / "merged.musicxml")

            part = next(item for item in merged if server._local_name(item) == "part")
            measures = [item for item in part if server._local_name(item) == "measure"]
            # 1 bar + the marker + 2 inserted bars + 1 bar, numbered 1..5.
            self.assertEqual([m.attrib.get("number") for m in measures], ["1", "2", "3", "4", "5"])
            # The marker keeps its printed meaning and gains a whole-bar rest;
            # the inserted bars are whole-bar rests of the same length.
            self.assertIsNotNone(server._multirest_value(measures[1]))
            for measure in measures[1:4]:
                durations = [
                    int(node.text) for node in measure.iter()
                    if server._local_name(node) == "duration"
                ]
                self.assertEqual(durations, [4])
            self.assertEqual(report["multirestExpansions"], [{"page": 1, "value": 3, "expanded": 3}])
            self.assertEqual(len(report["clonedMeasureIds"]), 2)
            self.assertIn("multirest-expanded", [item["code"] for item in report["warnings"]])
            self.assertEqual(report["meterAudit"]["offMeter"], [])

            # The printed page shows a single wide rest, so every inserted bar
            # shares the marker's rectangle in the measure map.
            map_name = server.build_homr_measure_map(
                pages,
                [[{"left": 0.1, "right": 0.9, "top": 0.2, "bottom": 0.3}]],
                [(1000, 1400)],
                work / "measure-map.json",
                cloned_measure_ids=report["clonedMeasureIds"],
                multirest_expanded=True,
            )
            payload = json.loads((work / map_name).read_text())
            self.assertEqual(payload["source"], "homr-staff-boxes+multirest-expanded")
            rects = [entry["rect"] for entry in payload["measures"]]
            self.assertEqual(len(rects), 5)
            self.assertEqual(rects[1], rects[2])
            self.assertEqual(rects[1], rects[3])
            self.assertNotEqual(rects[0], rects[1])
            self.assertNotEqual(rects[3], rects[4])
            # The three printed bars still tile the system's span exactly.
            self.assertAlmostEqual(
                rects[0]["width"] + rects[1]["width"] + rects[4]["width"], 0.8, places=6
            )


def pitched_measure(number: int, *pitches: str, slurs: dict[int, str] | None = None) -> str:
    """Measure of quarter notes like "C4"; slurs maps note index to start/stop."""
    notes = []
    for index, spec in enumerate(pitches):
        if spec == "rest":
            notes.append("<note><rest/><duration>1</duration></note>")
            continue
        step, octave = spec[0], spec[1]
        notation = ""
        if slurs and index in slurs:
            notation = f'<notations><slur type="{slurs[index]}" number="1"/></notations>'
        notes.append(
            f"<note><pitch><step>{step}</step><octave>{octave}</octave></pitch>"
            f"<duration>1</duration>{notation}</note>"
        )
    return f'<measure number="{number}">{"".join(notes)}</measure>'


@unittest.skipUnless(hasattr(server, "convert_same_pitch_slurs_to_ties"), "Feature is not part of this deployed core version")
class TieRecoveryTests(unittest.TestCase):
    """homr has no tie in its vocabulary: printed ties come out as slurs
    between equal pitches, or not at all. Both recovery paths are tested
    against what the player needs — a tie start/stop pair on the notes."""

    def part(self, xml: str) -> ET.Element:
        root = ET.fromstring(homr_page_xml(xml))
        return next(item for item in root if server._local_name(item) == "part")

    def ties(self, part: ET.Element) -> list[tuple[str, str | None]]:
        out = []
        for note in part.iter():
            if server._local_name(note) != "note":
                continue
            pitch = server._note_pitch(note)
            for child in note:
                if server._local_name(child) == "tie":
                    out.append((child.attrib.get("type"), pitch and pitch[0]))
        return out

    def test_a_same_pitch_slur_pair_becomes_the_tie_it_prints_as(self) -> None:
        part = self.part(
            pitched_measure(1, "C4", "C4", slurs={0: "start", 1: "stop"})
            + pitched_measure(2, "D4", "E4", slurs={0: "start", 1: "stop"})
        )
        converted = server.convert_same_pitch_slurs_to_ties(part)

        self.assertEqual(converted, 1)
        self.assertEqual(self.ties(part), [("start", "C"), ("stop", "C")])
        # The converted pair loses its slur; the real different-pitch slur stays.
        slurs = [item for item in part.iter() if server._local_name(item) == "slur"]
        self.assertEqual(len(slurs), 2)

    def test_a_rest_between_the_notes_forbids_conversion(self) -> None:
        part = self.part(
            pitched_measure(1, "C4", "rest", "C4", slurs={0: "start", 2: "stop"})
        )
        self.assertEqual(server.convert_same_pitch_slurs_to_ties(part), 0)
        self.assertEqual(self.ties(part), [])

    def test_donor_ties_graft_onto_matching_pitch_context(self) -> None:
        # homr read the notes but not the tie arc at all.
        target = self.part(
            pitched_measure(1, "C4", "D4", "E4", "F4") + pitched_measure(2, "F4", "G4")
        )
        donor = self.part(
            pitched_measure(1, "C4", "D4", "E4", "F4") + pitched_measure(2, "F4", "G4")
        )
        donor_notes = [
            item for item in donor.iter()
            if server._local_name(item) == "note" and server._note_pitch(item)
        ]
        server._add_tie(donor_notes[3], donor_notes[4])

        counts = server.graft_ties_from_donor(target, donor)

        self.assertEqual(counts["added"], 1)
        self.assertEqual(counts["unmatched"] + counts["ambiguous"], 0)
        self.assertEqual(self.ties(target), [("start", "F"), ("stop", "F")])

    def test_repeated_phrases_resolve_by_widening_the_context(self) -> None:
        # The same four-note phrase appears twice; only the second is tied.
        # A narrow window matches both copies, the widened one is unique.
        phrase = ("C4", "D4", "E4", "E4")
        target = self.part(
            pitched_measure(1, *phrase) + pitched_measure(2, *phrase)
            + pitched_measure(3, "G4", "A4")
        )
        donor = self.part(
            pitched_measure(1, *phrase) + pitched_measure(2, *phrase)
            + pitched_measure(3, "G4", "A4")
        )
        donor_notes = [
            item for item in donor.iter()
            if server._local_name(item) == "note" and server._note_pitch(item)
        ]
        server._add_tie(donor_notes[6], donor_notes[7])

        counts = server.graft_ties_from_donor(target, donor)

        self.assertEqual(counts, {
            "added": 1, "alreadyTied": 0, "ambiguous": 0, "unmatched": 0, "donorTies": 1,
        })
        stream = server._part_note_stream(target)
        self.assertTrue(server._note_has_tie(stream[6]["note"], "start"))
        self.assertFalse(server._note_has_tie(stream[2]["note"], "start"))

    def test_a_pitch_disagreement_between_engines_skips_the_graft(self) -> None:
        target = self.part(pitched_measure(1, "C4", "D4", "E4", "F4"))
        donor = self.part(pitched_measure(1, "C4", "D4", "B4", "B4"))
        donor_notes = [
            item for item in donor.iter()
            if server._local_name(item) == "note" and server._note_pitch(item)
        ]
        server._add_tie(donor_notes[2], donor_notes[3])

        counts = server.graft_ties_from_donor(target, donor)

        self.assertEqual(counts["added"], 0)
        self.assertEqual(counts["unmatched"], 1)
        self.assertEqual(self.ties(target), [])


@unittest.skipUnless(hasattr(server, "_png_grayscale"), "Feature is not part of this deployed core version")
class PngGrayscaleTests(unittest.TestCase):
    @staticmethod
    def build_png(width: int, height: int, pixel_rows: list[list[int]], color_type: int = 0) -> bytes:
        import zlib as z
        channels = {0: 1, 2: 3}[color_type]
        raw = b""
        for row in pixel_rows:
            raw += b"\x00" + bytes(
                value for pixel in row for value in ([pixel] * channels)
            )
        def chunk(kind: bytes, body: bytes) -> bytes:
            return (
                len(body).to_bytes(4, "big") + kind + body
                + z.crc32(kind + body).to_bytes(4, "big")
            )
        ihdr = (
            width.to_bytes(4, "big") + height.to_bytes(4, "big")
            + bytes([8, color_type, 0, 0, 0])
        )
        return (
            b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", z.compress(raw)) + chunk(b"IEND", b"")
        )

    def test_decodes_gray_and_rgb_pixels_identically(self) -> None:
        rows = [[0, 128, 255], [10, 20, 30]]
        for color_type in (0, 2):
            with tempfile.TemporaryDirectory(prefix="clarinet-png-") as directory:
                path = Path(directory) / "test.png"
                path.write_bytes(self.build_png(3, 2, rows, color_type))
                width, height, gray = server._png_grayscale(path)
                self.assertEqual((width, height), (3, 2))
                self.assertEqual(list(gray), [0, 128, 255, 10, 20, 30])

    def test_rejects_non_png_bytes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-png-") as directory:
            path = Path(directory) / "not.png"
            path.write_bytes(b"definitely not a png")
            with self.assertRaises(ValueError):
                server._png_grayscale(path)


@unittest.skipUnless(hasattr(server, "expand_multirest_measures"), "Feature is not part of this deployed core version")
class MultirestHintTests(unittest.TestCase):
    def merge_with_hints(self, hints):
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-hint-") as directory:
            work = Path(directory)
            page = work / "page-1.musicxml"
            page.write_bytes(homr_page_xml(
                full_bar(1, 4, meter_attributes(2, 2))
                + multirest_marker(2, 3)
                + full_bar(3, 4)
            ))
            return server.merge_homr_pages([page], work / "merged.musicxml", hints)

    def test_a_confident_printed_value_overrides_the_recognisers_count(self) -> None:
        merged, _pages, report = self.merge_with_hints(
            {(0, 0, 1): {"value": 12, "confidence": 1.0}}
        )
        self.assertEqual(report["mergedMeasures"], 2 + 12)
        expansion = report["multirestExpansions"][0]
        self.assertEqual((expansion["value"], expansion["expanded"]), (3, 12))
        # The stored marker follows the printed digit so notation and sound agree.
        marker_value = server._multirest_value(
            next(m for m in merged.iter() if server._local_name(m) == "measure"
                 and server._multirest_value(m))
        )
        self.assertEqual(marker_value, 12)
        self.assertIn(
            "multirest-ocr-corrected", [item["code"] for item in report["warnings"]]
        )

    def test_an_uncertain_reading_only_warns_and_keeps_the_recognisers_count(self) -> None:
        _merged, _pages, report = self.merge_with_hints(
            {(0, 0, 1): {"value": None, "uncertainValue": 9, "confidence": 1.0}}
        )
        self.assertEqual(report["mergedMeasures"], 2 + 3)
        warning = next(
            item for item in report["warnings"] if item["code"] == "multirest-uncertain"
        )
        self.assertIn("9", warning["message"])


@unittest.skipUnless(hasattr(server, "_drop_orphan_parts"), "Feature is not part of this deployed core version")
class OrphanPartTests(unittest.TestCase):
    def test_extra_parts_are_dropped_and_reported_instead_of_left_as_orphans(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-orphan-") as directory:
            work = Path(directory)
            page = work / "page-1.musicxml"
            page.write_bytes(f"""<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="P1"><part-name>Clarinet</part-name></score-part>
    <score-part id="P2"><part-name>Ghost</part-name></score-part>
  </part-list>
  <part id="P1">{note_measure(1, "C")}{note_measure(2, "D")}</part>
  <part id="P2">{note_measure(1, "E")}</part>
</score-partwise>
""".encode())

            merged, _pages, report = server.merge_homr_pages([page], work / "merged.musicxml")

            parts = [item for item in merged if server._local_name(item) == "part"]
            self.assertEqual([part.attrib.get("id") for part in parts], ["P1"])
            part_list = next(item for item in merged if server._local_name(item) == "part-list")
            self.assertEqual(
                [entry.attrib.get("id") for entry in part_list
                 if server._local_name(entry) == "score-part"],
                ["P1"],
            )
            self.assertEqual(report["orphanParts"], 1)
            self.assertIn("orphan-parts-dropped", [item["code"] for item in report["warnings"]])


class BuildHomrMeasureMapTests(unittest.TestCase):
    def _two_page_layout(self) -> tuple[list[list[list[ET.Element]]], list[list[dict[str, float]]]]:
        """Build a pages/staff-box fixture shaped like merge_homr_pages' output.

        Page 0 has one system of two equal-weight measures; page 1 has two
        systems (two measures, then one), matching the staff-box counts per
        page that build_homr_measure_map requires.
        """
        def measure() -> ET.Element:
            element = ET.Element("measure")
            note = ET.SubElement(element, "note")
            ET.SubElement(note, "duration").text = "1"
            return element

        page0_system0 = [measure(), measure()]
        page1_system0 = [measure(), measure()]
        page1_system1 = [measure()]
        pages = [[page0_system0], [page1_system0, page1_system1]]

        staff_box_pages = [
            [{"left": 0.1, "right": 0.9, "top": 0.2, "bottom": 0.3}],
            [
                {"left": 0.05, "right": 0.95, "top": 0.1, "bottom": 0.2},
                {"left": 0.1, "right": 0.5, "top": 0.5, "bottom": 0.6},
            ],
        ]
        return pages, staff_box_pages

    def test_writes_measure_map_json_with_expected_shape_and_page_indices(self) -> None:
        pages, staff_box_pages = self._two_page_layout()
        page_sizes = [(1000, 300), (1200, 400)]

        with tempfile.TemporaryDirectory(prefix="clarinet-homr-map-") as directory:
            output_path = Path(directory) / "measure-map.json"

            server.build_homr_measure_map(pages, staff_box_pages, page_sizes, output_path)

            payload = json.loads(output_path.read_text(encoding="utf-8"))

        self.assertEqual(payload["schemaVersion"], 1)
        self.assertEqual(payload["source"], "homr-staff-boxes")
        self.assertEqual(
            payload["pages"],
            [
                {"pageIndex": 0, "width": 1000, "height": 300},
                {"pageIndex": 1, "width": 1200, "height": 400},
            ],
        )

        measures = payload["measures"]
        # One entry per measure: 2 on page 0's single system, 2 + 1 on
        # page 1's two systems.
        self.assertEqual(len(measures), 5)
        self.assertEqual([item["sequenceIndex"] for item in measures], [0, 1, 2, 3, 4])
        # The first two measures belong to page 0, the rest to page 1 --
        # this is what lets the player know which rendered page to draw the
        # highlight rectangle on.
        self.assertEqual([item["pageIndex"] for item in measures], [0, 0, 1, 1, 1])

    def test_rects_within_a_system_are_ordered_non_overlapping_and_bounded_by_the_staff_box(self) -> None:
        pages, staff_box_pages = self._two_page_layout()
        page_sizes = [(1000, 300), (1200, 400)]

        with tempfile.TemporaryDirectory(prefix="clarinet-homr-map-") as directory:
            output_path = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(pages, staff_box_pages, page_sizes, output_path)
            measures = json.loads(output_path.read_text(encoding="utf-8"))["measures"]

        # Page 0's system has no barline data from homr, so its box's
        # left..right span must be shared out left-to-right between its two
        # equal-weight measures without gaps or overlap.
        first_box = staff_box_pages[0][0]
        page0_rects = [item["rect"] for item in measures if item["pageIndex"] == 0]
        self.assertEqual(len(page0_rects), 2)
        self.assertAlmostEqual(page0_rects[0]["x"], first_box["left"])
        self.assertAlmostEqual(page0_rects[0]["x"] + page0_rects[0]["width"], page0_rects[1]["x"])
        self.assertAlmostEqual(
            page0_rects[1]["x"] + page0_rects[1]["width"], first_box["right"]
        )

        # Page 1's two systems must each stay inside their own staff box and
        # not spill into the other system's horizontal span.
        page1_rects = [item["rect"] for item in measures if item["pageIndex"] == 1]
        system0_box, system1_box = staff_box_pages[1]
        system0_rects, system1_rects = page1_rects[:2], page1_rects[2:]
        for rect in system0_rects:
            self.assertGreaterEqual(rect["x"] + 1e-9, system0_box["left"])
            self.assertLessEqual(rect["x"] + rect["width"], system0_box["right"] + 1e-9)
        for rect in system1_rects:
            self.assertGreaterEqual(rect["x"] + 1e-9, system1_box["left"])
            self.assertLessEqual(rect["x"] + rect["width"], system1_box["right"] + 1e-9)

    def test_raises_runtime_error_when_staff_box_count_disagrees_with_system_count(self) -> None:
        # If the staff detector finds a different number of staves than the
        # transcriber found systems, there is no reliable way to pair them
        # up -- pairing them anyway would silently highlight the wrong
        # line, so this must fail loudly instead.
        pages, staff_box_pages = self._two_page_layout()
        # Page 1 has two systems but we only supply one staff box for it.
        staff_box_pages[1] = [staff_box_pages[1][0]]
        page_sizes = [(1000, 300), (1200, 400)]

        with tempfile.TemporaryDirectory(prefix="clarinet-homr-map-") as directory:
            output_path = Path(directory) / "measure-map.json"

            with self.assertRaises(RuntimeError):
                server.build_homr_measure_map(pages, staff_box_pages, page_sizes, output_path)

    def _draw_synthetic_score_png(
        self,
        path: Path,
        *,
        width: int = 1200,
        height: int = 400,
        staff_left: int = 80,
        staff_right: int = 1100,
        staff_top: int = 150,
        sp: int = 14,
        barlines: list[int] | None = None,
        stems: list[int] | None = None,
        add_margin_text: bool = False,
        draw_terminal: bool = True,
    ) -> None:
        from PIL import Image, ImageDraw

        img = Image.new("L", (width, height), 255)
        draw = ImageDraw.Draw(img)
        staff_bot = staff_top + 4 * sp
        # Draw 5 horizontal staff lines
        for line_idx in range(5):
            y = staff_top + line_idx * sp
            draw.line([(staff_left, y), (staff_right, y)], fill=15, width=2)
        # Draw treble-clef-like ink blob on the left
        draw.rectangle([staff_left + 10, max(0, staff_top - 6), staff_left + 36, min(height - 1, staff_bot + 6)], fill=25)
        # Optional right closing double barline
        if draw_terminal:
            draw.line([(staff_right - 10, staff_top), (staff_right - 10, staff_bot)], fill=15, width=2)
            draw.rectangle([staff_right - 4, staff_top, staff_right, staff_bot], fill=15)
        # Draw interior barlines spanning exact line 1..line 5
        for bx in (barlines or []):
            draw.line([(bx, staff_top), (bx, staff_bot)], fill=15, width=2)
        # Draw realistic noteheads + stems (which must NOT be chosen over real barlines)
        for sx in (stems or []):
            draw.line([(sx, max(0, staff_top - 10)), (sx, min(height - 1, staff_bot + 10))], fill=15, width=2)
            draw.ellipse([sx - sp, staff_top + sp, sx - 1, staff_top + 2 * sp], fill=15)
        # Optional vertical margin text separated by a blank gap past staff_right
        if add_margin_text:
            draw.rectangle([staff_right + 45, max(0, staff_top - 20), staff_right + 58, min(height - 1, staff_bot + 20)], fill=20)
        img.save(path)

    def test_aligns_measure_rectangles_to_detected_barlines_on_synthetic_png(self) -> None:
        # Three measures with intentionally asymmetric widths so a proportional
        # guess would miss by >100px, plus distracting note stems and margin ink.
        barlines = [320, 860]
        stems = [240, 500, 620, 740, 960]

        def bar(num: int, notes: int) -> ET.Element:
            m = ET.Element("measure", {"number": str(num), "width": "200"})
            if num == 1:
                attrs = ET.SubElement(m, "attributes")
                ET.SubElement(attrs, "divisions").text = "1"
            for _ in range(notes):
                n = ET.SubElement(m, "note")
                p = ET.SubElement(n, "pitch")
                ET.SubElement(p, "step").text = "C"
                ET.SubElement(p, "octave").text = "5"
                ET.SubElement(n, "duration").text = "1"
            return m

        pages = [[[bar(1, 4), bar(2, 4), bar(3, 4)]]]
        staff_box_pages = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]

        with tempfile.TemporaryDirectory(prefix="clarinet-homr-barlines-") as directory:
            page_png = Path(directory) / "page-001.png"
            self._draw_synthetic_score_png(
                page_png, barlines=barlines, stems=stems, add_margin_text=True
            )
            output_path = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                pages, staff_box_pages, [(1200, 400)], output_path, page_files=[page_png]
            )
            payload = json.loads(output_path.read_text(encoding="utf-8"))

        self.assertEqual(payload["source"], server.BARLINE_MAP_SOURCE)
        rects = [item["rect"] for item in payload["measures"]]
        self.assertEqual(len(rects), 3)
        b1_px = (rects[0]["x"] + rects[0]["width"]) * 1200
        b2_px = (rects[1]["x"] + rects[1]["width"]) * 1200
        end_px = (rects[2]["x"] + rects[2]["width"]) * 1200
        self.assertLess(abs(b1_px - 320), 4.0, f"barline 1 snapped to {b1_px}, expected 320")
        self.assertLess(abs(b2_px - 860), 4.0, f"barline 2 snapped to {b2_px}, expected 860")
        self.assertLess(abs(end_px - 1100), 6.0, f"right edge snapped to {end_px}, expected 1100")

    def test_folds_expanded_multirest_bars_onto_one_barline_aligned_slot(self) -> None:
        # Bar 1..4 is a 4-bar multi-measure rest printed as one wide slot (left..780),
        # followed by bar 5 (780..1100). All four rest bars must share the exact same rect.
        m1 = ET.fromstring(
            '<measure number="1"><attributes><divisions>1</divisions>'
            '<measure-style><multiple-rest>4</multiple-rest></measure-style></attributes>'
            '<note><rest/><duration>4</duration></note></measure>'
        )
        rest_bars = [
            ET.fromstring(f'<measure number="{n}"><note><rest/><duration>4</duration></note></measure>')
            for n in (2, 3, 4)
        ]
        m5 = ET.fromstring(
            '<measure number="5"><note><pitch><step>G</step><octave>4</octave></pitch>'
            '<duration>4</duration></note></measure>'
        )
        pages = [[[m1, *rest_bars, m5]]]
        staff_box_pages = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]

        with tempfile.TemporaryDirectory(prefix="clarinet-homr-mr-barlines-") as directory:
            page_png = Path(directory) / "page-001.png"
            self._draw_synthetic_score_png(page_png, barlines=[780])
            output_path = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                pages, staff_box_pages, [(1200, 400)], output_path, page_files=[page_png]
            )
            payload = json.loads(output_path.read_text(encoding="utf-8"))

        self.assertEqual(payload["source"], server.BARLINE_MAP_SOURCE)
        rects = [item["rect"] for item in payload["measures"]]
        self.assertEqual(len(rects), 5)
        for idx in (1, 2, 3):
            self.assertEqual(rects[idx], rects[0], "expanded multi-rest bars must share one rect")
        split_px = (rects[0]["x"] + rects[0]["width"]) * 1200
        self.assertLess(abs(split_px - 780), 4.0, f"multi-rest boundary snapped to {split_px}, expected 780")
        self.assertAlmostEqual(rects[4]["x"], rects[0]["x"] + rects[0]["width"], places=5)

    def test_falls_back_to_homr_staff_boxes_when_page_image_is_blank(self) -> None:
        from PIL import Image

        pages, staff_box_pages = self._two_page_layout()
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-blank-") as directory:
            p0 = Path(directory) / "page-001.png"
            p1 = Path(directory) / "page-002.png"
            Image.new("L", (1000, 300), 255).save(p0)
            Image.new("L", (1200, 400), 255).save(p1)
            output_path = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                pages, staff_box_pages, [(1000, 300), (1200, 400)], output_path, page_files=[p0, p1]
            )
            payload = json.loads(output_path.read_text(encoding="utf-8"))

        self.assertEqual(payload["source"], "homr-staff-boxes")
        self.assertEqual(len(payload["measures"]), 5)

    def test_compressed_multirest_never_swallows_following_pitched_or_ordinary_rest_bars(self) -> None:
        # Compressed 4-bar rest -> pitched bar -> ordinary single-bar rest.
        # None of them are hidden continuations, so all three must remain separate slots.
        m1 = ET.fromstring(
            '<measure number="1" width="200"><attributes><divisions>1</divisions>'
            '<measure-style><multiple-rest>4</multiple-rest></measure-style></attributes>'
            '<note><rest/><duration>4</duration></note></measure>'
        )
        m2 = ET.fromstring(
            '<measure number="2" width="200"><note><pitch><step>C</step><octave>5</octave></pitch>'
            '<duration>4</duration></note></measure>'
        )
        m3 = ET.fromstring(
            '<measure number="3" width="200"><note><rest/><duration>4</duration></note></measure>'
        )
        slots, _, _, _, _, _ = server.group_system_printed_slots([m1, m2, m3], 1, 0)
        self.assertEqual([slot.member_count for slot in slots], [1, 1, 1])

        # Compressed 2-bar rest immediately followed by a separately-printed rest with width
        m_mr2 = ET.fromstring(
            '<measure number="1" width="200"><attributes><divisions>1</divisions>'
            '<measure-style><multiple-rest>2</multiple-rest></measure-style></attributes>'
            '<note><rest/><duration>4</duration></note></measure>'
        )
        m_sep_rest = ET.fromstring(
            '<measure number="2" width="200"><note><rest/><duration>4</duration></note></measure>'
        )
        slots_sep, _, _, _, _, _ = server.group_system_printed_slots([m_mr2, m_sep_rest], 1, 0)
        self.assertEqual([slot.member_count for slot in slots_sep], [1, 1])

        # Expanded 4-bar rest whose 3rd bar carries a muted <cue/> note still folds cleanly
        m_exp1 = ET.fromstring(
            '<measure number="1" width="200"><attributes><divisions>1</divisions>'
            '<measure-style><multiple-rest>4</multiple-rest></measure-style></attributes>'
            '<note><rest/><duration>4</duration></note></measure>'
        )
        m_exp2 = ET.fromstring('<measure number="2"><note><rest/><duration>4</duration></note></measure>')
        m_exp3_cue = ET.fromstring(
            '<measure number="3"><note><cue/><pitch><step>G</step><octave>4</octave></pitch>'
            '<duration>4</duration></note></measure>'
        )
        m_exp4 = ET.fromstring('<measure number="4"><note><rest/><duration>4</duration></note></measure>')
        slots_cue, _, _, _, _, _ = server.group_system_printed_slots(
            [m_exp1, m_exp2, m_exp3_cue, m_exp4], 1, 0
        )
        self.assertEqual([slot.member_count for slot in slots_cue], [4])

    def test_preserves_narrow_final_bar_with_and_without_terminal_barline(self) -> None:
        # Three bars with interior barlines at 570 and 1070 on an 80..1100 staff:
        # the narrow 28-30px final bar must not be discarded or promoted to music_right.
        def bar(num: int) -> ET.Element:
            m = ET.Element("measure", {"number": str(num), "width": "200"})
            if num == 1:
                ET.SubElement(ET.SubElement(m, "attributes"), "divisions").text = "1"
            n = ET.SubElement(m, "note")
            p = ET.SubElement(n, "pitch")
            ET.SubElement(p, "step").text = "C"
            ET.SubElement(p, "octave").text = "5"
            ET.SubElement(n, "duration").text = "4"
            return m

        for draw_terminal in (True, False):
            with self.subTest(draw_terminal=draw_terminal):
                pages = [[[bar(1), bar(2), bar(3)]]]
                staff_box_pages = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]
                with tempfile.TemporaryDirectory(prefix="clarinet-narrow-final-") as directory:
                    page_png = Path(directory) / "page-001.png"
                    self._draw_synthetic_score_png(
                        page_png, barlines=[570, 1070], draw_terminal=draw_terminal
                    )
                    output_path = Path(directory) / "measure-map.json"
                    server.build_homr_measure_map(
                        pages, staff_box_pages, [(1200, 400)], output_path, page_files=[page_png]
                    )
                    payload = json.loads(output_path.read_text(encoding="utf-8"))

                self.assertEqual(payload["source"], server.BARLINE_MAP_SOURCE)
                rects = [item["rect"] for item in payload["measures"]]
                b1_px = (rects[0]["x"] + rects[0]["width"]) * 1200
                b2_px = (rects[1]["x"] + rects[1]["width"]) * 1200
                end_px = (rects[2]["x"] + rects[2]["width"]) * 1200
                self.assertLess(abs(b1_px - 570), 4.0, f"b1={b1_px}")
                self.assertLess(abs(b2_px - 1070), 4.0, f"b2={b2_px}")
                self.assertGreater(end_px, 1094.0, f"final bar clipped: end={end_px}")

    def test_top_edge_staff_clamps_top_and_bottom_independently(self) -> None:
        # Staff near the top edge (staff_top=12, sp=14 -> staff_bot=68, pad_y=40.3):
        # clipping top at 0 must not push the bottom boundary past (68 + 40.3) / 400.
        m1 = ET.fromstring(
            '<measure number="1"><attributes><divisions>1</divisions></attributes>'
            '<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note></measure>'
        )
        m2 = ET.fromstring(
            '<measure number="2"><note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration></note></measure>'
        )
        pages = [[[m1, m2]]]
        staff_box_pages = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 12 / 400, "bottom": 68 / 400}]]
        with tempfile.TemporaryDirectory(prefix="clarinet-top-edge-") as directory:
            page_png = Path(directory) / "page-001.png"
            self._draw_synthetic_score_png(page_png, staff_top=12, barlines=[600])
            output_path = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                pages, staff_box_pages, [(1200, 400)], output_path, page_files=[page_png]
            )
            payload = json.loads(output_path.read_text(encoding="utf-8"))

        self.assertEqual(payload["source"], server.BARLINE_MAP_SOURCE)
        rect = payload["measures"][0]["rect"]
        self.assertAlmostEqual(rect["y"], 0.0, places=5)
        expected_bot = (68.0 + 56.0 * 0.72) / 400.0
        self.assertLess(abs((rect["y"] + rect["height"]) - expected_bot), 0.015)

    def test_cancellation_during_barline_alignment_raises_processing_cancelled(self) -> None:
        m1 = ET.fromstring('<measure number="1"><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note></measure>')
        m2 = ET.fromstring('<measure number="2"><note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration></note></measure>')
        pages = [[[m1, m2]]]
        staff_box_pages = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]
        job = server.ProcessingJob("cancel-align")
        job.cancelled.set()
        with tempfile.TemporaryDirectory(prefix="clarinet-cancel-align-") as directory:
            page_png = Path(directory) / "page-001.png"
            self._draw_synthetic_score_png(page_png, barlines=[600])
            with self.assertRaises(server.ProcessingCancelled):
                server.build_homr_measure_map(
                    pages, staff_box_pages, [(1200, 400)], Path(directory) / "measure-map.json",
                    page_files=[page_png], job=job,
                )

    def test_mixed_success_page_tracks_per_system_alignment_and_rejects_low_overall_match(self) -> None:
        # Page with 1 real 2-bar staff (top) + 1 blank staff (bottom):
        # systems[0].aligned=True, systems[1].aligned=False; overall 1/2=50% passes.
        from PIL import Image, ImageDraw

        def bar(num: int) -> ET.Element:
            return ET.fromstring(
                f'<measure number="{num}"><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note></measure>'
            )

        pages = [[[bar(1), bar(2)], [bar(3), bar(4)]]]
        staff_box_pages = [[
            {"left": 80 / 1200, "right": 1100 / 1200, "top": 100 / 600, "bottom": 156 / 600},
            {"left": 80 / 1200, "right": 1100 / 1200, "top": 380 / 600, "bottom": 436 / 600},
        ]]
        with tempfile.TemporaryDirectory(prefix="clarinet-mixed-align-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1200, 600), 255)
            draw = ImageDraw.Draw(img)
            for line_idx in range(5):
                y = 100 + line_idx * 14
                draw.line([(80, y), (1100, y)], fill=15, width=2)
            for bx in (560, 1098):
                draw.line([(bx, 100), (bx, 156)], fill=15, width=2)
            img.save(page_png)

            aligned = server.align_measure_map_to_barlines(pages, staff_box_pages, [page_png])
            self.assertIsNotNone(aligned)
            payload, stats = aligned
            self.assertEqual([s["aligned"] for s in payload["systems"]], [True, False])
            self.assertEqual((stats["alignedSystems"], stats["totalSystems"]), (1, 2))

            # If system 2 has 4 bars (3 missing barlines), overall match is 1/4 < 50% -> fallback to None.
            pages_low = [[[bar(1), bar(2)], [bar(3), bar(4), bar(5), bar(6)]]]
            self.assertIsNone(server.align_measure_map_to_barlines(pages_low, staff_box_pages, [page_png]))


class PngSizeTests(unittest.TestCase):
    def _write_png(self, path: Path, width: int, height: int) -> None:
        # Only the signature plus the first 8 bytes of the IHDR chunk's
        # payload (width, height) matter to png_size, which reads exactly
        # the first 24 bytes and never validates the CRC or later chunks.
        signature = b"\x89PNG\r\n\x1a\n"
        chunk_length = struct.pack(">I", 13)
        chunk_type = b"IHDR"
        dimensions = struct.pack(">II", width, height)
        path.write_bytes(signature + chunk_length + chunk_type + dimensions)

    def test_reads_width_and_height_from_a_wellformed_ihdr_chunk(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-png-") as directory:
            path = Path(directory) / "page.png"
            self._write_png(path, 1240, 1754)

            self.assertEqual(server.png_size(path), (1240, 1754))

    def test_returns_unit_size_for_a_file_that_is_not_a_png(self) -> None:
        # page_sizes falls back to (1, 1) for anything unreadable rather
        # than raising, so a rendered page that failed to produce a valid
        # PNG does not take down the whole homr run.
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-png-") as directory:
            path = Path(directory) / "not-a-page.png"
            path.write_bytes(b"this is definitely not a PNG file")

            self.assertEqual(server.png_size(path), (1, 1))


if __name__ == "__main__":
    unittest.main()
