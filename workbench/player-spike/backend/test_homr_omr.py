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


def expanded_multirest(number: int, value: int, duration: int) -> str:
    """homr 0.7.1's other multi-measure-rest export: the marker holds a
    whole-bar rest and the other value - 1 bars follow as plain rest bars."""
    rest = f'<note><rest measure="yes" /><duration>{duration}</duration><voice>1</voice><staff>1</staff></note>'
    marker = (
        f'<measure number="{number}"><attributes><measure-style>'
        f"<multiple-rest>{value}</multiple-rest></measure-style></attributes>{rest}</measure>"
    )
    return marker + "".join(f'<measure number="{number + k}">{rest}</measure>' for k in range(1, value))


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


class MultirestExpansionTests(unittest.TestCase):
    """homr writes a printed multi-measure rest as one note-less measure.

    The convention of the score format is N measures: the first keeps the
    marker and its width, the other N - 1 are hidden whole-bar rests without
    a width, and measures are numbered continuously.
    """

    def merge(self, *page_bodies: str) -> tuple[list[ET.Element], list[list[list[ET.Element]]]]:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-multirest-") as directory:
            work = Path(directory)
            paths = []
            for index, body in enumerate(page_bodies):
                path = work / f"page-{index + 1}.musicxml"
                path.write_bytes(homr_page_xml(body))
                paths.append(path)
            merged, pages = server.merge_homr_pages(paths, work / "merged.musicxml")
        part = next(item for item in merged if server._local_name(item) == "part")
        return [item for item in part if server._local_name(item) == "measure"], pages

    def test_a_note_less_multirest_marker_is_not_folded_into_the_next_measure(self) -> None:
        measures, _pages = self.merge(
            full_bar(1, 4, meter_attributes(2, 2))
            + multirest_marker(2, 3)
            + note_measure(3, "G")
        )

        marked = [m for m in measures if m.find(".//multiple-rest") is not None]
        pitched = [m for m in measures if m.find(".//pitch") is not None]
        self.assertEqual(len(marked), 1)
        self.assertEqual(len(pitched), 1)
        self.assertIsNot(marked[0], pitched[0])
        self.assertEqual(marked[0].find(".//multiple-rest").text, "3")

    def test_the_marker_is_expanded_into_its_sounding_bars(self) -> None:
        measures, _pages = self.merge(
            full_bar(1, 4, meter_attributes(2, 2))
            + multirest_marker(2, 3)
            + full_bar(3, 4)
        )

        # 1 bar + the marker + 2 inserted bars + 1 bar, numbered 1..5.
        self.assertEqual([m.attrib.get("number") for m in measures], ["1", "2", "3", "4", "5"])
        # The marker keeps its printed meaning; with the 2 inserted bars it
        # makes three whole-bar rests of 4 units (2/4 at 2 divisions).
        self.assertEqual(measures[1].find(".//multiple-rest").text, "3")
        for measure in measures[1:4]:
            self.assertEqual(
                [int(node.text) for node in measure.iter() if server._local_name(node) == "duration"],
                [4],
            )
            self.assertEqual(len(measure.findall("note/rest[@measure='yes']")), 1)
        self.assertEqual(len(measures[2].findall(".//multiple-rest")), 0)
        self.assertEqual(len(measures[3].findall(".//multiple-rest")), 0)

    def test_hidden_bars_have_no_width_and_take_no_share_of_the_system(self) -> None:
        two_notes = (
            '<measure number="1">' + meter_attributes(2, 2)
            + '<note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration></note>'
            + '<note><pitch><step>D</step><octave>4</octave></pitch><duration>2</duration></note>'
            + '</measure>'
        )
        measures, _pages = self.merge(two_notes + multirest_marker(2, 3) + full_bar(3, 4))

        # The three printed bars weigh 2 : 1 : 1 (events per bar) and share
        # 3 * 200 units; the two hidden bars add nothing to either side.
        widths = [m.attrib.get("width") for m in measures]
        self.assertEqual(widths, ["300.00", "150.00", None, None, "150.00"])

    def test_an_unknown_bar_length_leaves_the_marker_as_it_is(self) -> None:
        cases = {
            "no time signature": meter_attributes(divisions=2),
            "no divisions": meter_attributes(beats=2),
            "bar is not a whole number of divisions": meter_attributes(1, 3, 8),
        }
        for label, attributes in cases.items():
            with self.subTest(label):
                measures, _pages = self.merge(
                    full_bar(1, 4, attributes) + multirest_marker(2, 3) + note_measure(3, "G")
                )

                # Nothing invented: three measures, the marker still there
                # and still alone, the bar after it still its own measure.
                self.assertEqual([m.attrib.get("number") for m in measures], ["1", "2", "3"])
                self.assertEqual(measures[1].find(".//multiple-rest").text, "3")
                self.assertEqual(measures[1].findall("note"), [])
                self.assertIsNotNone(measures[2].find(".//pitch"))

    def test_the_bar_length_carries_over_from_an_earlier_page(self) -> None:
        # homr restates the meter on a page only when it is printed there.
        measures, _pages = self.merge(
            full_bar(1, 4, meter_attributes(2, 2)),
            multirest_marker(1, 2) + note_measure(2, "G"),
        )

        self.assertEqual([m.attrib.get("number") for m in measures], ["1", "2", "3", "4"])
        for measure in measures[1:3]:
            self.assertEqual(
                [int(node.text) for node in measure.iter() if server._local_name(node) == "duration"],
                [4],
            )

    def test_a_split_bar_next_to_a_multirest_is_still_joined(self) -> None:
        # 4/4 at divisions 1: full bar, a bar split 1 + 3, then a 2-bar rest.
        # The rest is two full bars, so the split pair is corroborated.
        measures, _pages = self.merge(
            full_bar(1, 4, meter_attributes(1, 4))
            + full_bar(2, 1)
            + full_bar(3, 3)
            + multirest_marker(4, 2)
        )

        # 1 bar + the joined bar + 2 rest bars.
        self.assertEqual([m.attrib.get("number") for m in measures], ["1", "2", "3", "4"])

    def test_a_closing_barline_moves_to_the_last_bar_of_the_rest(self) -> None:
        marker = (
            '<measure number="2"><attributes><measure-style><multiple-rest>3</multiple-rest>'
            '</measure-style></attributes><barline location="right">'
            '<repeat direction="backward"/></barline></measure>'
        )
        measures, _pages = self.merge(
            full_bar(1, 4, meter_attributes(2, 2)) + marker + full_bar(3, 4)
        )

        has_repeat = [m.find("barline/repeat") is not None for m in measures]
        self.assertEqual(has_repeat, [False, False, False, True, False])
        # The barline closes the measure, so it comes after the rest note.
        self.assertEqual(
            [server._local_name(item) for item in measures[3]], ["note", "barline"]
        )

    def test_homr_s_already_expanded_multirest_keeps_one_visible_bar(self) -> None:
        measures, _pages = self.merge(
            full_bar(1, 4, meter_attributes(1, 4))
            + expanded_multirest(2, 3, 4)
            + full_bar(5, 4)
        )

        self.assertEqual([m.attrib.get("number") for m in measures], ["1", "2", "3", "4", "5"])
        self.assertEqual(["width" in m.attrib for m in measures], [True, True, False, False, True])

    def test_rest_bars_that_do_not_fill_the_marker_s_count_stay_visible(self) -> None:
        # The marker says 3 bars but only one plain rest bar follows it.
        measures, _pages = self.merge(
            full_bar(1, 4, meter_attributes(1, 4))
            + expanded_multirest(2, 2, 4).replace("<multiple-rest>2<", "<multiple-rest>3<")
            + note_measure(4, "G")
        )

        self.assertEqual(["width" in m.attrib for m in measures], [True, True, True, True])

    def test_the_bars_of_a_multirest_share_one_rectangle_in_the_measure_map(self) -> None:
        # Both forms homr writes: a note-less marker, and the already expanded run.
        for rest_xml in (multirest_marker(2, 3), expanded_multirest(2, 3, 8)):
            with self.subTest(rest_xml=rest_xml[:60]):
                self._assert_one_rectangle_for_the_multirest(rest_xml)

    def _assert_one_rectangle_for_the_multirest(self, rest_xml: str) -> None:
        def pitched_bar(number: int, step: str, attributes: str = "") -> str:
            return (
                f'<measure number="{number}">{attributes}<note><pitch><step>{step}</step>'
                f'<octave>4</octave></pitch><duration>4</duration></note></measure>'
            )

        with tempfile.TemporaryDirectory(prefix="clarinet-homr-multirest-map-") as directory:
            work = Path(directory)
            page = work / "page-1.musicxml"
            page.write_bytes(homr_page_xml(
                pitched_bar(1, "C", meter_attributes(2, 2))
                + rest_xml
                + pitched_bar(5, "G")
            ))
            _merged, pages = server.merge_homr_pages([page], work / "merged.musicxml")

            # The printed page shows three slots: a bar, one wide rest, a bar.
            page_png = work / "page-001.png"
            BuildHomrMeasureMapTests._draw_synthetic_score_png(self, page_png, barlines=[320, 780])  # type: ignore[arg-type]
            staff_box_pages = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]
            output_path = work / "measure-map.json"
            server.build_homr_measure_map(
                pages, staff_box_pages, [(1200, 400)], output_path, page_files=[page_png]
            )
            payload = json.loads(output_path.read_text(encoding="utf-8"))

        # Barline snapping, not the proportional fallback, did the layout.
        self.assertEqual(payload["source"], server.BARLINE_MAP_SOURCE)
        rects = [item["rect"] for item in payload["measures"]]
        self.assertEqual(len(rects), 5)
        self.assertEqual(rects[1], rects[2])
        self.assertEqual(rects[1], rects[3])
        self.assertNotEqual(rects[0], rects[1])
        self.assertNotEqual(rects[3], rects[4])
        left = lambda rect: rect["x"] * 1200
        right = lambda rect: (rect["x"] + rect["width"]) * 1200
        self.assertLess(abs(right(rects[0]) - 320), 4.0)
        self.assertLess(abs(left(rects[1]) - 320), 4.0)
        self.assertLess(abs(right(rects[3]) - 780), 4.0)
        self.assertLess(abs(left(rects[4]) - 780), 4.0)
        self.assertLess(abs(right(rects[4]) - 1100), 6.0)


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


@unittest.skipUnless(hasattr(server, "read_printed_multirest_values"), "Feature is not part of this deployed core version")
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

    def test_detects_interior_double_barline_with_narrow_two_pixel_gap(self) -> None:
        # An interior double barline (two 4px vertical strokes separated by a 2px white gap)
        # becomes a 12px run under a 3px horizontal window; splitting on single-column coverage
        # must recover it as a high-confidence double barline instead of dropping it for a stem.
        from PIL import Image, ImageDraw

        def bar(num: int) -> ET.Element:
            return ET.fromstring(
                f'<measure number="{num}" width="200"><note><pitch><step>C</step><octave>5</octave></pitch>'
                f'<duration>4</duration></note></measure>'
            )

        pages = [[[bar(1), bar(2), bar(3)]]]
        staff_box_pages = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]
        with tempfile.TemporaryDirectory(prefix="clarinet-double-bar-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1200, 400), 255)
            draw = ImageDraw.Draw(img)
            for line_idx in range(5):
                y = 150 + line_idx * 14
                draw.line([(80, y), (1100, y)], fill=15, width=2)
            # Single interior barline at 420
            draw.line([(420, 150), (420, 206)], fill=15, width=2)
            # Interior double barline at 760..763 + 2px gap + 766..769 (center 764.5)
            draw.rectangle([760, 150, 763, 206], fill=15)
            draw.rectangle([766, 150, 769, 206], fill=15)
            # Distracting stem nearby at 830
            draw.line([(830, 146), (830, 210)], fill=15, width=2)
            draw.ellipse([816, 164, 829, 178], fill=15)
            # Terminal closing barline
            draw.rectangle([1096, 150, 1100, 206], fill=15)
            img.save(page_png)

            output_path = Path(directory) / "measure-map.json"
            # Detector-level check: must classify the 4-2-4 barline as a true double barline
            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            staff = server._locate_staff_lines(gray, 80, 1100, 105, 251, 56.0)
            assert staff is not None
            cands = server._detect_barline_candidates(gray, staff)
            doubles = [c for c in cands if c.is_double and abs(c.x - 764.5) < 3.0]
            self.assertEqual(len(doubles), 1, f"expected double barline at ~764.5, got {[(c.x, c.is_double, c.score) for c in cands]}")
            self.assertEqual((doubles[0].x_left, doubles[0].x_right), (760, 769))

            server.build_homr_measure_map(
                pages, staff_box_pages, [(1200, 400)], output_path, page_files=[page_png]
            )
            payload = json.loads(output_path.read_text(encoding="utf-8"))

        self.assertEqual(payload["source"], server.BARLINE_MAP_SOURCE)
        rects = [item["rect"] for item in payload["measures"]]
        b1_px = (rects[0]["x"] + rects[0]["width"]) * 1200
        b2_px = (rects[1]["x"] + rects[1]["width"]) * 1200
        self.assertLess(abs(b1_px - 420), 4.0, f"b1={b1_px}")
        self.assertLess(abs(b2_px - 764.5), 4.0, f"b2={b2_px}, expected double barline ~764.5")

    def test_opposing_stems_never_forge_a_double_and_stems_never_chain_onto_a_barline(self) -> None:
        from PIL import Image, ImageDraw

        with tempfile.TemporaryDirectory(prefix="clarinet-neg-double-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1200, 400), 255)
            draw = ImageDraw.Draw(img)
            for line_idx in range(5):
                y = 150 + line_idx * 14
                draw.line([(80, y), (1100, y)], fill=15, width=2)
            # 1) Genuine barline at x=440 followed by three protruding stems at 455, 470, 485
            draw.line([(440, 150), (440, 206)], fill=15, width=2)
            for sx in (455, 470, 485):
                draw.line([(sx, 134), (sx, 206)], fill=15, width=2)
                draw.ellipse([sx - 12, 178, sx - 1, 192], fill=15)
            # 2) Opposing upward + downward protruding stems 2px apart at 740..741 and 744..745
            draw.rectangle([740, 134, 741, 206], fill=15)
            draw.rectangle([744, 150, 745, 222], fill=15)
            # 3) Clean single barline at x=920 for comparison
            draw.line([(920, 150), (920, 206)], fill=15, width=2)
            img.save(page_png)

            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            staff = server._locate_staff_lines(gray, 80, 1100, 105, 251, 56.0)
            assert staff is not None
            cands = server._detect_barline_candidates(gray, staff)

        # Real barline at 440 must survive unchained (not dragged to ~466)
        near_440 = [c for c in cands if abs(c.x - 440) < 4.0]
        self.assertEqual(len(near_440), 1, f"barline at 440 was absorbed: {[(c.x, c.is_double, c.score) for c in cands]}")
        self.assertFalse(near_440[0].is_double)

        # Opposing stems at ~742 must NOT become a double barline or outscore the real 920 barline
        clean_920 = next(c for c in cands if abs(c.x - 920) < 4.0)
        near_742 = [c for c in cands if 735 <= c.x <= 752]
        for cand in near_742:
            self.assertFalse(cand.is_double, f"opposing stems forged a double: {cand.x} score={cand.score}")
            self.assertLess(cand.score, clean_920.score)

    def test_barline_with_next_notehead_after_a_gap_outranks_a_full_staff_beamed_stem(self) -> None:
        # The next bar's first chord sits just right of barline 2 (clear gap, then
        # noteheads), so the wide side window sees a blob; a beamed stem nearby spans
        # exactly line 1..line 5 (beam on the top line, notehead inside the staff), so
        # nothing protrudes. The barline must still outrank the stem and win the DP.
        from PIL import Image, ImageDraw

        def bar(num: int) -> ET.Element:
            m = ET.Element("measure", {"number": str(num), "width": "200"})
            if num == 1:
                attrs = ET.SubElement(m, "attributes")
                ET.SubElement(attrs, "divisions").text = "1"
            for _ in range(4):
                n = ET.SubElement(m, "note")
                p = ET.SubElement(n, "pitch")
                ET.SubElement(p, "step").text = "C"
                ET.SubElement(p, "octave").text = "5"
                ET.SubElement(n, "duration").text = "1"
            return m

        top, sp = 150, 14
        bot = top + 4 * sp
        with tempfile.TemporaryDirectory(prefix="clarinet-gap-notehead-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1200, 400), 255)
            draw = ImageDraw.Draw(img)
            for line_idx in range(5):
                draw.line([(80, top + line_idx * sp), (1100, top + line_idx * sp)], fill=15, width=2)
            draw.rectangle([90, top - 6, 116, bot + 6], fill=25)
            draw.line([(1090, top), (1090, bot)], fill=15, width=2)
            draw.rectangle([1096, top, 1100, bot], fill=15)
            draw.rectangle([458, top, 462, bot], fill=15)
            # Barline 2, then a two-note chord after a clear 5px gap.
            draw.rectangle([778, top, 782, bot], fill=15)
            draw.ellipse([788, top + sp + 1, 803, top + 2 * sp - 1], fill=15)
            draw.ellipse([788, top + 2 * sp + 1, 803, top + 3 * sp - 1], fill=15)
            draw.rectangle([802, top + sp + 6, 803, bot + 20], fill=15)
            # Beamed stems spanning exactly line 1..line 5, noteheads fused on their left.
            draw.rectangle([848, top, 852, bot], fill=15)
            draw.ellipse([834, bot - sp + 1, 850, bot - 1], fill=15)
            draw.rectangle([848, top - 2, 910, top + 4], fill=15)
            draw.rectangle([908, top, 911, bot], fill=15)
            draw.ellipse([894, top + 2 * sp + 1, 910, top + 3 * sp - 1], fill=15)
            img.save(page_png)

            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            staff = server._locate_staff_lines(gray, 80, 1100, 105, 251, 56.0)
            assert staff is not None
            cands = server._detect_barline_candidates(gray, staff)

            output_path = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                [[[bar(1), bar(2), bar(3)]]],
                [[{"left": 80 / 1200, "right": 1100 / 1200, "top": top / 400, "bottom": bot / 400}]],
                [(1200, 400)],
                output_path,
                page_files=[page_png],
            )
            payload = json.loads(output_path.read_text(encoding="utf-8"))

        barline = next(c for c in cands if abs(c.x - 780) < 3.0)
        stems = [c for c in cands if 845 <= c.x <= 915]
        for stem in stems:
            self.assertGreater(
                barline.score, stem.score,
                f"barline {barline.x}={barline.score:.2f} vs stem {stem.x}={stem.score:.2f}",
            )
        rects = [item["rect"] for item in payload["measures"]]
        b2_px = (rects[1]["x"] + rects[1]["width"]) * 1200
        self.assertLess(abs(b2_px - 780), 4.0, f"barline 2 snapped to {b2_px}, expected 780")

    def test_split_substroke_cannot_borrow_neighbor_ink_and_merge_cap_and_short_protrusions(self) -> None:
        from PIL import Image, ImageDraw

        with tempfile.TemporaryDirectory(prefix="clarinet-r2-reg-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1200, 400), 255)
            draw = ImageDraw.Draw(img)
            for line_idx in range(5):
                y = 150 + line_idx * 14
                draw.line([(80, y), (1100, y)], fill=15, width=2)
            # 1) Split borrowing regression: full stroke 440..445 + 1px gap at 446 (bridged by
            #    3-px window into a single wide parent run) + partial upper stroke at 447
            #    (150..188, raw_cov>=0.65 so it enters build_confined_stroke) + unrelated lower
            #    segment at 448 (186..206, outside 447). Confined validation must reject 447
            #    instead of borrowing x=448.
            draw.rectangle([440, 150, 445, 206], fill=15)
            draw.rectangle([447, 150, 447, 188], fill=15)
            draw.rectangle([448, 186, 448, 206], fill=15)

            # 2) Barline at 560..561 + short stem 12px away at 572..573 must NOT merge.
            draw.rectangle([560, 150, 561, 206], fill=15)
            draw.rectangle([572, 150, 573, 206], fill=15)

            # 3) Short (6px) opposing stem protrusions 2px apart at 680..681 and 684..685 must NOT merge.
            draw.rectangle([680, 144, 681, 206], fill=15)
            draw.rectangle([684, 150, 685, 212], fill=15)

            # 4) Three clean-ended strokes where every adjacent pair qualifies (gap=4px, clean_ends=True)
            #    at 800..801, 805..806, 810..811: merge cap must stop at 2 strokes and leave the 3rd separate.
            draw.rectangle([800, 150, 801, 206], fill=15)
            draw.rectangle([805, 150, 806, 206], fill=15)
            draw.rectangle([810, 150, 811, 206], fill=15)

            img.save(page_png)
            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            staff = server._locate_staff_lines(gray, 80, 1100, 105, 251, 56.0)
            assert staff is not None
            cands = server._detect_barline_candidates(gray, staff)

        near_443 = [c for c in cands if 435 <= c.x <= 455]
        self.assertTrue(all(not c.is_double for c in near_443), f"borrowed ink forged double: {near_443}")

        near_560 = [c for c in cands if 555 <= c.x <= 580]
        self.assertTrue(all(not c.is_double for c in near_560), f"stem 12px away absorbed barline: {near_560}")
        self.assertTrue(any(abs(c.x - 560.5) < 2.0 for c in near_560), f"barline at 560 missing: {near_560}")

        near_682 = [c for c in cands if 675 <= c.x <= 692]
        self.assertTrue(all(not c.is_double for c in near_682), f"short 6px opposing stems forged double: {near_682}")

        near_805 = [c for c in cands if 795 <= c.x <= 818]
        self.assertEqual(len(near_805), 2, f"expected 1 pair + 1 isolated 3rd stroke, got {near_805}")
        self.assertTrue(near_805[0].is_double and not near_805[1].is_double, f"merge cap failed: {near_805}")

        # 5) Single barline whose left 3-px halo column sits directly under a rehearsal mark
        #    must still measure protrusion at its ink core (not the empty halo column).
        with tempfile.TemporaryDirectory(prefix="clarinet-r2-halo-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1200, 400), 255)
            draw = ImageDraw.Draw(img)
            for line_idx in range(5):
                y = 150 + line_idx * 14
                draw.line([(80, y), (1100, y)], fill=15, width=2)
            # Clean barline at 500..502 with dark rehearsal box overhang at 498 (left halo = 499)
            draw.rectangle([500, 150, 502, 206], fill=15)
            draw.rectangle([496, 134, 498, 146], fill=15)
            img.save(page_png)
            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            staff = server._locate_staff_lines(gray, 80, 1100, 105, 251, 56.0)
            assert staff is not None
            halo_cands = [c for c in server._detect_barline_candidates(gray, staff) if abs(c.x - 501.0) < 3.0]
            self.assertEqual(len(halo_cands), 1)
            self.assertGreater(halo_cands[0].score, 2.0, f"halo column polluted barline score: {halo_cands}")

    def test_terminal_snapping_respects_continuing_staff_lines_and_virtual_node_fallback(self) -> None:
        from PIL import Image, ImageDraw

        with tempfile.TemporaryDirectory(prefix="clarinet-r2-dp-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1200, 400), 255)
            draw = ImageDraw.Draw(img)
            # System 1: staff runs 80..1100, penultimate bar at 1093..1094 with continuing staff lines
            # (closing barline undetected) -> must NOT clip music_right from 1100 down to 1094.
            for line_idx in range(5):
                y = 100 + line_idx * 14
                draw.line([(80, y), (1100, y)], fill=15, width=2)
            draw.rectangle([1093, 100, 1094, 156], fill=15)

            # System 2: staff actually ends at closing barline 1100..1101, plus tiny trailing specks
            # at 1109 (no staff lines after 1101) -> MUST snap music_right back from 1109 to 1101.
            for line_idx in range(5):
                y = 240 + line_idx * 14
                draw.line([(80, y), (1101, y)], fill=15, width=2)
            draw.rectangle([1099, 240, 1101, 296], fill=15)
            for sx in (1105, 1107, 1109):
                draw.point((sx, 260), fill=15)
            img.save(page_png)

            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            staff1 = server._StaffGeometry([(80.0, 100.0), (1100.0, 100.0)], 14.0, 80, 1100, 140)
            cands1 = [server._BarlineCandidate(x=1093.5, x_left=1093, x_right=1094, score=2.1, is_double=False)]
            slots_1 = [server._PrintedSlot(1, [4.0], False, 0.0)]
            rects1, _, _ = server._align_system_dp(gray, staff1, cands1, slots_1, [1.0], 0, False)
            self.assertAlmostEqual(rects1[0][1], 1100.0, delta=0.5)

            staff2 = server._StaffGeometry([(80.0, 240.0), (1109.0, 240.0)], 14.0, 80, 1109, 140)
            cands2 = [server._BarlineCandidate(x=1100.0, x_left=1099, x_right=1101, score=2.1, is_double=False)]
            rects2, _, _ = server._align_system_dp(gray, staff2, cands2, slots_1, [1.0], 0, False)
            self.assertAlmostEqual(rects2[0][1], 1101.0, delta=0.5)

            staff2_dbl = server._StaffGeometry([(80.0, 240.0), (1125.0, 240.0)], 14.0, 80, 1125, 140)
            cands2_dbl = [server._BarlineCandidate(x=1098.0, x_left=1095, x_right=1101, score=2.7, is_double=True)]
            rects2_dbl, _, _ = server._align_system_dp(gray, staff2_dbl, cands2_dbl, slots_1, [1.0], 0, False)
            self.assertAlmostEqual(rects2_dbl[0][1], 1101.0, delta=0.5)

            # Virtual-node preservation: candidate at 493 (score=1.40) near virtual boundary 490
            # must NOT suppress 490 and prevent DP from matching a genuine barline at 504
            # when 504 - 493 = 11 < min_slot_w (12.6).
            staff3 = server._StaffGeometry([(80.0, 100.0), (1100.0, 100.0)], 14.0, 80, 1100, 140)
            music_left = server._find_music_left(gray, staff3, 0, False, 1100.0, 493.0)
            span = 1100.0 - music_left
            w1 = (490.0 - music_left) / span
            w2 = (504.0 - 490.0) / span
            w3 = (1100.0 - 504.0) / span
            slots_3 = [
                server._PrintedSlot(1, [4.0], False, 0.0),
                server._PrintedSlot(1, [4.0], False, 0.0),
                server._PrintedSlot(1, [4.0], False, 0.0),
            ]
            cands3 = [
                server._BarlineCandidate(x=493.0, x_left=492, x_right=494, score=1.40, is_double=False),
                server._BarlineCandidate(x=504.0, x_left=503, x_right=505, score=2.10, is_double=False),
            ]
            rects3, matched3, total3 = server._align_system_dp(gray, staff3, cands3, slots_3, [w1, w2, w3], 0, False)
            self.assertEqual((matched3, total3), (1, 2))
            self.assertAlmostEqual(rects3[1][1], 504.0, delta=0.5)

    def test_locate_staff_lines_rejects_single_segment_beam_kink_and_keeps_interior_barlines(self) -> None:
        from PIL import Image, ImageDraw

        with tempfile.TemporaryDirectory(prefix="clarinet-anchor-kink-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1600, 320), 255)
            draw = ImageDraw.Draw(img)
            # Gently tilted 5-line staff (y_top: 120 at x=100 -> 128 at x=1500, 3px scan lines).
            sp = 14
            for line_idx in range(5):
                y0 = 120 + line_idx * sp
                y1 = 128 + line_idx * sp
                draw.line([(100, y0), (1500, y1)], fill=20, width=3)
            # In segment 2 (x=450..800), draw dense noteheads in space 1 (penalizing the
            # true top space) plus a heavy horizontal beam 1 staff space below line 5 so
            # an unguarded 5-line comb filter jumps down by +1 staff space (+14px).
            for bx in range(460, 790, 22):
                yt = int(round(120 + 8 * (bx - 100) / 1400))
                draw.rectangle([bx, yt + 3, bx + 14, yt + sp - 3], fill=15)
            for beam_dy in (5 * sp,):
                y0 = int(round(120 + 8 * (450 - 100) / 1400)) + beam_dy
                y1 = int(round(120 + 8 * (800 - 100) / 1400)) + beam_dy
                draw.line([(450, y0), (800, y1)], fill=15, width=4)
            # Interior barlines inside and adjacent to segment 2
            for bx in (440, 720, 1100):
                yt = int(round(120 + 8 * (bx - 100) / 1400))
                draw.rectangle([bx - 1, yt, bx + 1, yt + 4 * sp], fill=15)
            img.save(page_png)

            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            staff = server._locate_staff_lines(gray, 100, 1500, 75, 255, 56.0)
            assert staff is not None
            # All 4 anchors (including the re-locked x=625 segment) must survive near the true line.
            self.assertEqual(len(staff.anchors), 4, f"expected 4 anchors, got {staff.anchors}")
            self.assertTrue(
                any(abs(ax - 625.0) < 2.0 for ax, _ in staff.anchors),
                f"re-locked anchor at x=625 was dropped: {staff.anchors}",
            )
            for ax, ay in staff.anchors:
                expected_y = 120.0 + 8.0 * (ax - 100.0) / 1400.0
                self.assertLess(abs(ay - expected_y), 3.0, f"anchor kink at x={ax}: got {ay}, expected {expected_y}")
            cands = server._detect_barline_candidates(gray, staff)
            for bx in (440, 720, 1100):
                self.assertTrue(
                    any(abs(c.x - bx) < 3.0 for c in cands),
                    f"missing barline at x={bx}; got {[(c.x, c.score) for c in cands]}",
                )

        # Gently bowed clean staff (10px parabolic bow across 1400px) must preserve all 4
        # original anchors (no dropped right edge) and 12px bow with beams in both middle
        # segments must never push the clean outer anchor down by +1 staff space.
        with tempfile.TemporaryDirectory(prefix="clarinet-anchor-bow-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1600, 320), 255)
            draw = ImageDraw.Draw(img)
            sp = 14
            for x in range(100, 1501):
                u = (x - 800.0) / 700.0
                yt = int(round(120.0 + 10.0 * (u * u)))
                for line_idx in range(5):
                    ly = yt + line_idx * sp
                    draw.line([(x, ly - 1), (x, ly + 1)], fill=20, width=1)
            img.save(page_png)
            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            bow_staff = server._locate_staff_lines(gray, 100, 1500, 75, 255, 56.0)
            assert bow_staff is not None
            self.assertEqual(len(bow_staff.anchors), 4, f"bowed staff lost an anchor: {bow_staff.anchors}")
            self.assertGreaterEqual(bow_staff.staff_right, 1480)

            # 12px bow + beams in both middle segments (x=450..1150)
            page_png2 = Path(directory) / "page-002.png"
            img2 = Image.new("L", (1600, 320), 255)
            draw2 = ImageDraw.Draw(img2)
            for x in range(100, 1501):
                u = (x - 800.0) / 700.0
                yt = int(round(120.0 + 12.0 * (u * u)))
                for line_idx in range(5):
                    ly = yt + line_idx * sp
                    draw2.line([(x, ly - 1), (x, ly + 1)], fill=20, width=1)
            for bx in range(460, 1140, 22):
                u = (bx - 800.0) / 700.0
                yt = int(round(120.0 + 12.0 * (u * u)))
                draw2.rectangle([bx, yt + 3, bx + 14, yt + sp - 3], fill=15)
                draw2.rectangle([bx, yt + 5 * sp - 2, bx + 20, yt + 5 * sp + 2], fill=15)
            img2.save(page_png2)
            gray2 = server._load_grayscale_page(page_png2)
            assert gray2 is not None
            bow2_staff = server._locate_staff_lines(gray2, 100, 1500, 75, 255, 56.0)
            assert bow2_staff is not None
            right_anchor = bow2_staff.anchors[-1]
            expected_right_y = 120.0 + 12.0 * ((right_anchor[0] - 800.0) / 700.0) ** 2
            self.assertLess(
                abs(right_anchor[1] - expected_right_y),
                3.0,
                f"2-beam bow shifted clean right anchor: {bow2_staff.anchors}",
            )

            # 5px local warp in segment 3 + beam-shifted leftmost segment must NOT pull
            # the clean interior segment at x=625 off the staff or lose barline at x=720.
            page_png3 = Path(directory) / "page-003.png"
            img3 = Image.new("L", (1600, 320), 255)
            draw3 = ImageDraw.Draw(img3)
            for x in range(100, 1501):
                y = 120 + round(5 * max(0.0, min(1.0, (x - 800) / 55.0, (1150 - x) / 55.0)))
                for li in range(5):
                    draw3.line([(x, y + 14 * li - 1), (x, y + 14 * li + 1)], fill=20)
            for x in range(105, 431, 22):
                draw3.rectangle([x, 123, x + 14, 131], fill=15)
            draw3.rectangle([100, 188, 450, 191], fill=15)
            draw3.rectangle([719, 120, 721, 176], fill=15)
            img3.save(page_png3)
            gray3 = server._load_grayscale_page(page_png3)
            assert gray3 is not None
            warp_staff = server._locate_staff_lines(gray3, 100, 1500, 75, 255, 56.0)
            assert warp_staff is not None
            mid_anchor = next(ay for ax, ay in warp_staff.anchors if abs(ax - 625.0) < 2.0)
            self.assertLess(abs(mid_anchor - 122.0), 3.0, f"clean interior anchor moved: {warp_staff.anchors}")
            warp_cands = server._detect_barline_candidates(gray3, warp_staff)
            self.assertTrue(
                any(abs(c.x - 720.0) < 4.0 for c in warp_cands),
                f"barline at 720 lost on warped staff: {warp_cands}",
            )

        # Gently slanted straight staff with dense space-1 noteheads + below-staff
        # beam in the leftmost outer segment (x=100..450, mirroring Toccata Marziale
        # rehearsal 5) must re-lock segment 0 onto the consensus line and detect the
        # barline inside segment 0.
        with tempfile.TemporaryDirectory(prefix="clarinet-outer-kink-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1600, 320), 255)
            draw = ImageDraw.Draw(img)
            sp = 14
            for line_idx in range(5):
                y0 = 110 + line_idx * sp
                y1 = 122 + line_idx * sp
                draw.line([(100, y0), (1500, y1)], fill=20, width=3)
            for bx in range(110, 420, 22):
                yt = int(round(110 + 12 * (bx - 100) / 1400))
                draw.rectangle([bx, yt + 3, bx + 14, yt + sp - 3], fill=15)
            y0_beam = 110 + 5 * sp
            y1_beam = int(round(110 + 12 * (430 - 100) / 1400)) + 5 * sp
            draw.line([(100, y0_beam), (430, y1_beam)], fill=15, width=4)
            for bx in (430, 800, 1150):
                yt = int(round(110 + 12 * (bx - 100) / 1400))
                draw.rectangle([bx - 1, yt, bx + 1, yt + 4 * sp], fill=15)
            img.save(page_png)
            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            outer_staff = server._locate_staff_lines(gray, 100, 1500, 65, 255, 56.0)
            assert outer_staff is not None
            left_anchor = outer_staff.anchors[0]
            expected_left_y = 110.0 + 12.0 * (left_anchor[0] - 100.0) / 1400.0
            self.assertLess(
                abs(left_anchor[1] - expected_left_y),
                3.0,
                f"outer left anchor stayed beam-kinked: {outer_staff.anchors}",
            )
            outer_cands = server._detect_barline_candidates(gray, outer_staff)
            self.assertTrue(
                any(abs(c.x - 430.0) < 3.0 for c in outer_cands),
                f"missing barline at x=430 after outer re-lock: {[(c.x, c.score) for c in outer_cands]}",
            )

        # Moving the outer anchor also moves the staff between it and the next
        # anchor (x=625), not just inside segment 0 (x=100..450). A barline the
        # un-corrected staff detects at x=455 must veto the re-lock just like one
        # inside the slice would.
        with tempfile.TemporaryDirectory(prefix="clarinet-outer-kink-edge-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1600, 320), 255)
            draw = ImageDraw.Draw(img)
            sp = 14
            for line_idx in range(5):
                draw.line([(100, 110 + line_idx * sp), (1500, 122 + line_idx * sp)], fill=20, width=3)
            for bx in range(110, 420, 22):
                yt = int(round(110 + 12 * (bx - 100) / 1400))
                draw.rectangle([bx, yt + 3, bx + 14, yt + sp - 3], fill=15)
            draw.line(
                [(100, 110 + 5 * sp), (430, int(round(110 + 12 * (430 - 100) / 1400)) + 5 * sp)],
                fill=15,
                width=4,
            )
            for bx in (430, 800, 1150):
                yt = int(round(110 + 12 * (bx - 100) / 1400))
                draw.rectangle([bx - 1, yt, bx + 1, yt + 4 * sp], fill=15)
            # Spans line 1..line 5 of the un-corrected (beam-kinked) staff at x=455.
            draw.rectangle([455, 120, 456, 175], fill=15)
            img.save(page_png)
            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            edge_staff = server._locate_staff_lines(gray, 100, 1500, 65, 255, 56.0)
            assert edge_staff is not None
            edge_cands = server._detect_barline_candidates(gray, edge_staff)
            self.assertTrue(
                any(abs(c.x - 455.5) < 3.0 and c.score >= 1.2 for c in edge_cands),
                f"re-lock dropped the barline at x=455 past the slice edge: "
                f"{edge_staff.anchors} {[(c.x, c.score) for c in edge_cands]}",
            )

        # Counterexample: genuine 1-staff-space left-end bend (y=133.5 in seg 0,
        # y=120 in segs 1-3) with a barline at x=250 plus an overhead beam at
        # y=119.5 must keep the bent anchor near y=133.5 and keep the barline at x=250.
        with tempfile.TemporaryDirectory(prefix="clarinet-outer-warp-") as directory:
            page_png = Path(directory) / "page-001.png"
            img = Image.new("L", (1600, 320), 255)
            draw = ImageDraw.Draw(img)
            sp = 14
            for x in range(100, 1501):
                bend = 13.5 * max(0.0, min(1.0, (550.0 - x) / 140.0))
                yt = int(round(120.0 + bend))
                for line_idx in range(5):
                    ly = yt + line_idx * sp
                    draw.line([(x, ly - 1), (x, ly + 1)], fill=20)
            draw.line([(120, 120), (420, 120)], fill=15, width=3)
            draw.rectangle([249, 134, 251, 134 + 4 * sp], fill=15)
            img.save(page_png)
            gray = server._load_grayscale_page(page_png)
            assert gray is not None
            bent_staff = server._locate_staff_lines(gray, 100, 1500, 65, 255, 56.0)
            assert bent_staff is not None
            self.assertGreater(
                bent_staff.anchors[0][1],
                130.0,
                f"genuine left bend was overwritten by beam: {bent_staff.anchors}",
            )
            bent_cands = server._detect_barline_candidates(gray, bent_staff)
            self.assertTrue(
                any(abs(c.x - 250.0) < 3.0 for c in bent_cands),
                f"barline at x=250 lost on bent outer segment: {[(c.x, c.score) for c in bent_cands]}",
            )

            # Same bent-staff + beam setup with a note stem at x=150 (matching the beam-shifted
            # height 120..176): count-only checks see 1 vs 1 and drop the real barline at x=250,
            # so position-preserving validation must keep the bent anchor and x=250 barline.
            page_png2 = Path(directory) / "page-002.png"
            draw.rectangle([149, 120, 151, 120 + 4 * sp], fill=15)
            img.save(page_png2)
            gray2 = server._load_grayscale_page(page_png2)
            assert gray2 is not None
            stem_staff = server._locate_staff_lines(gray2, 100, 1500, 65, 255, 56.0)
            assert stem_staff is not None
            self.assertGreater(
                stem_staff.anchors[0][1],
                130.0,
                f"stem fooled outer re-lock onto beam: {stem_staff.anchors}",
            )
            stem_cands = server._detect_barline_candidates(gray2, stem_staff)
            self.assertTrue(
                any(abs(c.x - 250.0) < 3.0 for c in stem_cands),
                f"barline at x=250 dropped for stem at x=150: {[(c.x, c.score) for c in stem_cands]}",
            )


def _seg_bar(x: float, *, y: float = 120.0, w: float = 2.0, h: float = 40.0) -> dict:
    return {"x": x, "y": y, "w": w, "h": h}


def _seg_head(x: float, *, y: float = 120.0, w: float = 12.0, h: float = 10.0, stem: bool = True) -> dict:
    return {"x": x, "y": y, "w": w, "h": h, "stem": stem}


def _seg(bars: list[dict] | None = None, heads: list[dict] | None = None) -> dict:
    return {"schemaVersion": 1, "unit_px": 10.0, "bars": bars or [], "heads": heads or []}


def _unit_staff(right: int = 1000) -> "server._StaffGeometry":
    # One anchor: top line at y=100, staff space 10 -> lines at 100..140.
    return server._StaffGeometry(((0.0, 100.0),), 10.0, 50, right, 128)


def _cand(x: float, *, score: float = 1.0, double: bool = False, half: int = 1) -> "server._BarlineCandidate":
    return server._BarlineCandidate(x, int(x - half), int(x + half), score, double)


class HomrSegmentationPathsTests(unittest.TestCase):
    def test_python_is_the_interpreter_next_to_the_selected_homr(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-") as directory:
            fake_homr = Path(directory) / "Scripts" / "homr.exe"
            with mock.patch.object(server, "HOMR", fake_homr):
                python = server.homr_python()
        expected = "python.exe" if os.name == "nt" else "python"
        self.assertEqual(python, fake_homr.parent / expected)

    def test_segmentation_file_sits_next_to_the_page(self) -> None:
        page = Path("somewhere") / "pages" / "page-1.png"
        self.assertEqual(
            server.homr_segmentation_path(page), Path("somewhere") / "pages" / "page-1.homr-seg.json"
        )

    def test_sidecar_script_compiles_and_never_writes_musicxml(self) -> None:
        compile(server.HOMR_SEGMENTATION_SCRIPT, "homr-segmentation-sidecar", "exec")
        lowered = server.HOMR_SEGMENTATION_SCRIPT.lower()
        self.assertIn("schemaversion", lowered)
        self.assertNotIn("musicxml", lowered)
        self.assertNotIn("write_staff", lowered)


class LoadHomrSegmentationTests(unittest.TestCase):
    def _load(self, text: str | None) -> dict | None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-") as directory:
            page = Path(directory) / "page-1.png"
            if text is not None:
                server.homr_segmentation_path(page).write_text(text, encoding="utf-8")
            return server._load_homr_segmentation(page)

    def test_reads_a_valid_file_and_ignores_extra_keys(self) -> None:
        seg = _seg([_seg_bar(100.0)], [_seg_head(200.0)])
        seg["all_vertical"] = [{"x": 1}]
        seg["paired_stems"] = 3
        loaded = self._load(json.dumps(seg))
        assert loaded is not None
        self.assertEqual(loaded["bars"], [_seg_bar(100.0)])
        self.assertEqual(loaded["heads"], [_seg_head(200.0)])

    def test_accepts_empty_lists(self) -> None:
        self.assertEqual(self._load(json.dumps(_seg()))["bars"], [])  # type: ignore[index]

    def test_missing_file_is_none(self) -> None:
        self.assertIsNone(self._load(None))

    def test_unreadable_or_non_json_is_none(self) -> None:
        self.assertIsNone(self._load("{not json"))
        self.assertIsNone(self._load(""))
        self.assertIsNone(self._load("[1, 2]"))

    def test_bars_or_heads_missing_or_not_lists_is_none(self) -> None:
        self.assertIsNone(self._load(json.dumps({"heads": []})))
        self.assertIsNone(self._load(json.dumps({"bars": []})))
        self.assertIsNone(self._load(json.dumps({"bars": {}, "heads": []})))
        self.assertIsNone(self._load(json.dumps({"bars": [], "heads": "x"})))

    def test_entries_must_be_dicts_with_numeric_fields(self) -> None:
        self.assertIsNone(self._load(json.dumps(_seg([5]))))
        self.assertIsNone(self._load(json.dumps(_seg([{"x": 1, "y": 2, "w": 3}]))))
        self.assertIsNone(self._load(json.dumps(_seg([{"x": "1", "y": 2, "w": 3, "h": 4}]))))
        self.assertIsNone(self._load(json.dumps(_seg([{"x": None, "y": 2, "w": 3, "h": 4}]))))
        self.assertIsNone(self._load(json.dumps(_seg([{"x": True, "y": 2, "w": 3, "h": 4}]))))

    def test_non_finite_numbers_are_rejected(self) -> None:
        for bad in ("NaN", "Infinity", "-Infinity"):
            text = '{"bars": [{"x": %s, "y": 1, "w": 2, "h": 3}], "heads": []}' % bad
            self.assertIsNone(self._load(text), bad)
            text = (
                '{"bars": [], "heads": [{"x": 1, "y": 2, "w": %s, "h": 3, "stem": true}]}' % bad
            )
            self.assertIsNone(self._load(text), bad)

    def test_heads_need_a_boolean_stem(self) -> None:
        head = _seg_head(200.0)
        del head["stem"]
        self.assertIsNone(self._load(json.dumps(_seg(heads=[head]))))
        head["stem"] = 1
        self.assertIsNone(self._load(json.dumps(_seg(heads=[head]))))
        head["stem"] = "yes"
        self.assertIsNone(self._load(json.dumps(_seg(heads=[head]))))


class RunHomrSegmentationTests(unittest.TestCase):
    def _page(self, directory: str) -> Path:
        page = Path(directory) / "page-1.png"
        page.write_bytes(b"png")
        return page

    @staticmethod
    def _writer(payload: str = '{"bars": [], "heads": []}', returncode: int = 0):
        def run(command, *args, **kwargs):
            if returncode == 0 and payload is not None:
                Path(command[-1]).write_text(payload, encoding="utf-8")
            return server.subprocess.CompletedProcess(command, returncode, "", "boom")
        return run

    def test_runs_the_sidecar_under_homr_python_and_publishes_the_file_atomically(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-") as directory:
            page = self._page(directory)
            calls: list[list[str]] = []

            def run(command, *args, **kwargs):
                calls.append(list(command))
                self.assertFalse(server.homr_segmentation_path(page).exists())
                return self._writer()(command, *args, **kwargs)

            with mock.patch.object(server.subprocess, "run", side_effect=run):
                self.assertTrue(server.run_homr_segmentation(page, None, 30))

            self.assertTrue(server.homr_segmentation_path(page).is_file())
            self.assertEqual(sorted(p.name for p in Path(directory).iterdir()), ["page-1.homr-seg.json", "page-1.png"])
        command = calls[0]
        self.assertEqual(command[0], str(server.homr_python()))
        self.assertEqual(command[1], "-c")
        self.assertEqual(command[2], server.HOMR_SEGMENTATION_SCRIPT)
        self.assertEqual(command[3], str(page))
        self.assertNotEqual(command[4], str(server.homr_segmentation_path(page)))

    def test_failures_return_false_and_leave_no_file(self) -> None:
        cases = {
            "non-zero exit": dict(side_effect=self._writer(returncode=1)),
            "no output file": dict(side_effect=self._writer(payload=None)),  # type: ignore[arg-type]
            "timeout": dict(side_effect=server.subprocess.TimeoutExpired(["x"], 1)),
            "os error": dict(side_effect=FileNotFoundError("no python")),
        }
        for name, kwargs in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-") as directory:
                page = self._page(directory)
                with mock.patch.object(server.subprocess, "run", **kwargs):
                    self.assertFalse(server.run_homr_segmentation(page, None, 30))
                self.assertEqual([p.name for p in Path(directory).iterdir()], ["page-1.png"])

    def test_a_failed_run_removes_a_stale_file_from_an_earlier_recognition(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-") as directory:
            page = self._page(directory)
            server.homr_segmentation_path(page).write_text("{}", encoding="utf-8")
            with mock.patch.object(server.subprocess, "run", side_effect=self._writer(returncode=1)):
                self.assertFalse(server.run_homr_segmentation(page, None, 30))
            self.assertFalse(server.homr_segmentation_path(page).exists())

    def test_with_a_job_it_goes_through_the_managed_process(self) -> None:
        job = server.ProcessingJob("song")
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-") as directory:
            page = self._page(directory)
            with (
                mock.patch.object(server, "run_managed_process", side_effect=self._writer()) as managed,
                mock.patch.object(server.subprocess, "run", side_effect=AssertionError("must not bypass the job")),
            ):
                self.assertTrue(server.run_homr_segmentation(page, job, 42))
        self.assertIs(managed.call_args.args[1], job)
        self.assertEqual(managed.call_args.kwargs["timeout_seconds"], 42)

    def test_cancellation_propagates_and_other_managed_failures_do_not(self) -> None:
        job = server.ProcessingJob("song")
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-") as directory:
            page = self._page(directory)
            with mock.patch.object(server, "run_managed_process", side_effect=server.ProcessingCancelled("x")):
                with self.assertRaises(server.ProcessingCancelled):
                    server.run_homr_segmentation(page, job, 30)
            self.assertEqual([p.name for p in Path(directory).iterdir()], ["page-1.png"])
            with mock.patch.object(
                server, "run_managed_process", side_effect=server.subprocess.TimeoutExpired(["x"], 1)
            ):
                self.assertFalse(server.run_homr_segmentation(page, job, 30))


class ApplyHomrSegmentationTests(unittest.TestCase):
    def _apply(self, candidates, seg, staff=None):
        return server._apply_homr_segmentation(candidates, staff or _unit_staff(), seg)

    def test_constants_match_the_measured_prototype(self) -> None:
        self.assertEqual(server._HOMR_SEG_BAR_MATCH_SP, 0.6)
        self.assertEqual(server._HOMR_SEG_VETO_EDGE_SP, 0.35)
        self.assertEqual(server._HOMR_SEG_BOOST_SCORE, 3.0)
        self.assertEqual(server._HOMR_SEG_NEW_SCORE, 1.5)

    # --- veto -----------------------------------------------------------------
    def test_veto_drops_a_candidate_on_a_stemmed_head_edge(self) -> None:
        # Head centre 306, width 12 -> left edge 300, right edge 312.
        keep = _cand(500.0)
        for x in (300.0, 303.4, 312.0, 315.4):
            with self.subTest(x=x):
                out, edge = self._apply([_cand(x), keep], _seg(heads=[_seg_head(306.0)]))
                self.assertEqual([c.x for c in out], [500.0])
                self.assertIsNone(edge)

    def test_veto_tolerance_is_035_staff_spaces(self) -> None:
        out, _ = self._apply([_cand(296.4)], _seg(heads=[_seg_head(306.0)]))  # 3.6 from the edge
        self.assertEqual([c.x for c in out], [296.4])

    def test_no_veto_when_a_homr_bar_is_close_to_the_candidate(self) -> None:
        out, _ = self._apply(
            [_cand(300.0)], _seg(bars=[_seg_bar(305.5)], heads=[_seg_head(306.0)])
        )
        self.assertEqual([c.x for c in out], [300.0])

    def test_no_veto_for_double_barlines(self) -> None:
        out, _ = self._apply([_cand(300.0, double=True)], _seg(heads=[_seg_head(306.0)]))
        self.assertEqual([c.x for c in out], [300.0])

    def test_heads_without_stem_or_outside_the_staff_never_veto(self) -> None:
        for head in (_seg_head(306.0, stem=False), _seg_head(306.0, y=300.0), _seg_head(306.0, y=80.0)):
            with self.subTest(head=head):
                out, _ = self._apply([_cand(300.0)], _seg(heads=[head]))
                self.assertEqual([c.x for c in out], [300.0])

    # --- boost / insertion -----------------------------------------------------
    def test_a_bar_boosts_every_candidate_within_06_staff_spaces(self) -> None:
        near_a, near_b, far, strong = _cand(400.0), _cand(405.9), _cand(409.0), _cand(401.0, score=4.0)
        out, _ = self._apply([near_a, near_b, far, strong], _seg(bars=[_seg_bar(402.0)]))
        by_x = {c.x: c.score for c in out}
        self.assertEqual(by_x, {400.0: 3.0, 405.9: 3.0, 409.0: 1.0, 401.0: 4.0})

    def test_callers_candidates_are_not_mutated(self) -> None:
        original = _cand(400.0)
        out, _ = self._apply([original], _seg(bars=[_seg_bar(400.0)]))
        self.assertEqual(original.score, 1.0)
        self.assertEqual(out[0].score, 3.0)
        self.assertIsNot(out[0], original)

    def test_a_homr_only_bar_is_inserted_with_score_15_and_the_list_stays_sorted(self) -> None:
        out, _ = self._apply([_cand(200.0), _cand(800.0)], _seg(bars=[_seg_bar(500.7, w=3.0)]))
        self.assertEqual([c.x for c in out], [200.0, 500.7, 800.0])
        new = out[1]
        self.assertEqual((new.x_left, new.x_right, new.score, new.is_double), (499, 502, 1.5, False))

    def test_a_bar_outside_the_staff_is_ignored(self) -> None:
        for y in (50.0, 200.0):
            with self.subTest(y=y):
                out, _ = self._apply([_cand(200.0)], _seg(bars=[_seg_bar(500.0, y=y)]))
                self.assertEqual([c.x for c in out], [200.0])

    def test_the_staff_band_follows_a_tilted_staff(self) -> None:
        # Top line slopes from y=100 at x=0 to y=200 at x=1000.
        staff = server._StaffGeometry(((0.0, 100.0), (1000.0, 200.0)), 10.0, 50, 1000, 128)
        on_staff = _seg_bar(900.0, y=220.0)   # staff spans 190..230 there, band 180..240
        off_staff = _seg_bar(100.0, y=220.0)  # staff spans 110..150 there, band 100..160
        out, _ = self._apply([], _seg(bars=[on_staff, off_staff]), staff)
        self.assertEqual([c.x for c in out], [900.0])

    def test_an_empty_segmentation_adds_nothing_and_keeps_candidates_sorted_by_x(self) -> None:
        out, edge = self._apply([_cand(300.0), _cand(100.0)], _seg())
        self.assertEqual([(c.x, c.score) for c in out], [(100.0, 1.0), (300.0, 1.0)])
        self.assertIsNone(edge)

    # --- terminal --------------------------------------------------------------
    def test_a_homr_bar_before_trailing_clutter_gives_a_new_right_edge(self) -> None:
        cands = [_cand(300.0), _cand(960.0), _cand(985.0)]
        out, edge = self._apply(cands, _seg(bars=[_seg_bar(960.0, w=2.0)]))
        self.assertEqual(edge, 961)
        self.assertEqual([c.x for c in out], [300.0, 960.0])  # the clutter past the bar is dropped

    def test_the_rightmost_qualifying_bar_wins(self) -> None:
        out, edge = self._apply(
            [], _seg(bars=[_seg_bar(700.0), _seg_bar(930.0, w=4.0), _seg_bar(500.0)])
        )
        self.assertEqual(edge, 932)
        self.assertEqual([c.x for c in out], [500.0, 700.0, 930.0])

    def test_no_terminal_edge_when_a_head_lies_right_of_the_bar(self) -> None:
        for head_x in (963.5, 980.0):
            with self.subTest(head_x=head_x):
                _, edge = self._apply(
                    [], _seg(bars=[_seg_bar(960.0)], heads=[_seg_head(head_x, stem=False)])
                )
                self.assertIsNone(edge)
        _, edge = self._apply([], _seg(bars=[_seg_bar(960.0)], heads=[_seg_head(962.0)]))
        self.assertEqual(edge, 961)  # head centre 2 px right is within 0.3 sp: it belongs to the bar's own measure
        _, edge = self._apply([], _seg(bars=[_seg_bar(960.0)], heads=[_seg_head(500.0, y=300.0)]))
        self.assertEqual(edge, 961)  # a head outside the staff band does not count

    def test_bars_too_close_to_or_too_far_from_the_staff_edge_are_not_ends(self) -> None:
        # right - x must lie strictly between 1.5 sp (15) and 8 sp (80).
        for x in (985.0, 920.0, 910.0):
            with self.subTest(x=x):
                _, edge = self._apply([], _seg(bars=[_seg_bar(x)]))
                self.assertIsNone(edge)
        _, edge = self._apply([], _seg(bars=[_seg_bar(984.0)]))
        self.assertEqual(edge, 985)

    def test_no_terminal_edge_when_a_closing_barline_sits_at_the_staff_edge(self) -> None:
        _, edge = self._apply([], _seg(bars=[_seg_bar(960.0), _seg_bar(990.0)]))  # homr bar within 1.5 sp of the edge
        self.assertIsNone(edge)
        _, edge = self._apply([_cand(995.0)], _seg(bars=[_seg_bar(960.0)]))  # a detected candidate at the edge
        self.assertIsNone(edge)

    def test_closing_candidate_tolerance_differs_for_single_and_double_lines(self) -> None:
        # Single: x_right within max(12, 1.1 sp) = 12 of the staff edge.
        single_far = server._BarlineCandidate(985.0, 984, 987, 1.0, False)   # 13 away
        single_near = server._BarlineCandidate(985.0, 984, 988, 1.0, False)  # 12 away
        # Double: within max(18, 2.2 sp) = 22.
        double_far = server._BarlineCandidate(975.0, 974, 977, 1.0, True)    # 23 away
        double_near = server._BarlineCandidate(975.0, 974, 978, 1.0, True)   # 22 away
        bar = _seg(bars=[_seg_bar(930.0)])
        self.assertEqual(self._apply([single_far], bar)[1], 931)
        self.assertIsNone(self._apply([single_near], bar)[1])
        self.assertEqual(self._apply([double_far], bar)[1], 931)
        self.assertIsNone(self._apply([double_near], bar)[1])

    def test_closing_check_sees_the_candidate_inserted_for_a_wide_homr_bar(self) -> None:
        # The bar is 16 px from the edge (a genuine end), but its box reaches x=988, 12 px from the edge,
        # so the candidate inserted for it counts as a closing barline.
        out, edge = self._apply([], _seg(bars=[_seg_bar(984.0, w=8.0)]))
        self.assertIsNone(edge)
        self.assertEqual([c.x for c in out], [984.0])


class HomrSegmentationAlignmentTests(unittest.TestCase):
    """End to end through build_homr_measure_map with a synthetic page."""

    def _draw(self, path: Path) -> None:
        # Two real barlines; with no help the DP prefers the one nearer the middle.
        BuildHomrMeasureMapTests._draw_synthetic_score_png(self, path, barlines=[540, 720])  # type: ignore[arg-type]

    @staticmethod
    def _two_measures() -> list[list[list[ET.Element]]]:
        def bar(num: int) -> ET.Element:
            measure = ET.Element("measure", {"number": str(num), "width": "200"})
            if num == 1:
                attrs = ET.SubElement(measure, "attributes")
                ET.SubElement(attrs, "divisions").text = "1"
            for _ in range(4):
                note = ET.SubElement(measure, "note")
                pitch = ET.SubElement(note, "pitch")
                ET.SubElement(pitch, "step").text = "C"
                ET.SubElement(pitch, "octave").text = "5"
                ET.SubElement(note, "duration").text = "1"
            return measure

        return [[[bar(1), bar(2)]]]

    def _boundary_px(self, seg: dict | None) -> float:
        boxes = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-e2e-") as directory:
            page = Path(directory) / "page-1.png"
            self._draw(page)
            if seg is not None:
                server.homr_segmentation_path(page).write_text(json.dumps(seg), encoding="utf-8")
            output = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                self._two_measures(), boxes, [(1200, 400)], output, page_files=[page]
            )
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(payload["source"], server.BARLINE_MAP_SOURCE)
        rects = [item["rect"] for item in payload["measures"]]
        self.assertEqual(len(rects), 2)
        return (rects[0]["x"] + rects[0]["width"]) * 1200

    def test_a_segmentation_file_moves_the_boundary_and_no_file_keeps_the_old_result(self) -> None:
        seg = _seg(bars=[_seg_bar(720.0, y=178.0, w=3.0, h=56.0)])
        without = self._boundary_px(None)
        with_seg = self._boundary_px(seg)
        self.assertLess(abs(without - 540.0), 4.0, f"unexpected old boundary {without}")
        self.assertLess(abs(with_seg - 720.0), 4.0, f"boundary {with_seg} did not follow the homr bar")

    def test_a_corrupt_segmentation_file_is_the_same_as_none(self) -> None:
        boxes = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-e2e-") as directory:
            page = Path(directory) / "page-1.png"
            self._draw(page)
            server.homr_segmentation_path(page).write_text("{broken", encoding="utf-8")
            output = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                self._two_measures(), boxes, [(1200, 400)], output, page_files=[page]
            )
            corrupt = json.loads(output.read_text(encoding="utf-8"))
        self.assertAlmostEqual(
            (corrupt["measures"][0]["rect"]["x"] + corrupt["measures"][0]["rect"]["width"]) * 1200,
            self._boundary_px(None),
        )

    def test_the_payload_has_no_new_keys(self) -> None:
        boxes = [[{"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}]]
        with tempfile.TemporaryDirectory(prefix="clarinet-homr-seg-e2e-") as directory:
            page = Path(directory) / "page-1.png"
            self._draw(page)
            server.homr_segmentation_path(page).write_text(
                json.dumps(_seg(bars=[_seg_bar(720.0, y=178.0, w=3.0, h=56.0)])), encoding="utf-8"
            )
            output = Path(directory) / "measure-map.json"
            server.build_homr_measure_map(
                self._two_measures(), boxes, [(1200, 400)], output, page_files=[page]
            )
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(set(payload), {"schemaVersion", "source", "pages", "systems", "measures"})


_RECON_BOX = {"left": 80 / 1200, "right": 1100 / 1200, "top": 150 / 400, "bottom": 206 / 400}


def _recon_measure(num: int, *, notes: int = 0, rest: bool = False) -> ET.Element:
    """One synthetic measure: ``notes`` pitched quarter-pair notes, or one whole rest, or nothing."""
    measure = ET.Element("measure", {"number": str(num)})
    if num == 1:
        ET.SubElement(ET.SubElement(measure, "attributes"), "divisions").text = "1"
    for _ in range(notes):
        note = ET.SubElement(measure, "note")
        pitch = ET.SubElement(note, "pitch")
        ET.SubElement(pitch, "step").text = "C"
        ET.SubElement(pitch, "octave").text = "5"
        ET.SubElement(note, "duration").text = str(4 // notes)
    if rest:
        note = ET.SubElement(measure, "note")
        ET.SubElement(note, "rest")
        ET.SubElement(note, "duration").text = "4"
    return measure


def _draw_multirest_bar(path: Path, x0: int, x1: int, *, staff_top: int = 150, sp: int = 14, thick: int = 8) -> None:
    """Draw the thick bar of a multi-measure rest, centred on the middle staff line (staff_top + 2 sp)."""
    from PIL import Image, ImageDraw

    img = Image.open(path).convert("L")
    middle = staff_top + 2 * sp
    ImageDraw.Draw(img).rectangle([x0, middle - thick // 2, x1, middle + thick // 2 - 1], fill=15)
    img.save(path)


def _recon_rects_px(
    measures: list[ET.Element],
    *,
    barlines: list[int],
    hbars: list[tuple[int, int]] | None = None,
    seg_bars: list[int] | None = None,
    head_xs: list[int] | None = None,
) -> list[tuple[float, float]]:
    """Build the measure map of a one-system synthetic page; return each measure's (left, right) in pixels.

    The page is 1200 px wide with the staff at y=150..206 (space 14 px). ``seg_bars`` and ``head_xs`` are
    homr's boxes: written to the sidecar next to the page only when either is given.
    """
    with tempfile.TemporaryDirectory(prefix="clarinet-recon-") as directory:
        page = Path(directory) / "page-1.png"
        BuildHomrMeasureMapTests._draw_synthetic_score_png(None, page, barlines=barlines)  # type: ignore[arg-type]
        for x0, x1 in hbars or []:
            _draw_multirest_bar(page, x0, x1)
        if seg_bars is not None or head_xs is not None:
            seg = _seg(
                bars=[_seg_bar(x, y=178.0, w=3.0, h=56.0) for x in seg_bars or []],
                heads=[_seg_head(x, y=178.0) for x in head_xs or []],
            )
            server.homr_segmentation_path(page).write_text(json.dumps(seg), encoding="utf-8")
        output = Path(directory) / "measure-map.json"
        server.build_homr_measure_map([[measures]], [[_RECON_BOX]], [(1200, 400)], output, page_files=[page])
        payload = json.loads(output.read_text(encoding="utf-8"))
    assert payload["source"] == server.BARLINE_MAP_SOURCE, payload["source"]
    return [(item["rect"]["x"] * 1200, (item["rect"]["x"] + item["rect"]["width"]) * 1200) for item in payload["measures"]]


class ReconcileFoldTests(unittest.TestCase):
    """Bars 2-4 are whole rests with no multirest marker: only the page can say they print as one slot."""

    @staticmethod
    def _measures() -> list[ET.Element]:
        return [
            _recon_measure(1, notes=1),
            _recon_measure(2, rest=True),
            _recon_measure(3, rest=True),
            _recon_measure(4, rest=True),
            _recon_measure(5, notes=1),
        ]

    def _rects(self, *, hbars: list[tuple[int, int]], with_seg: bool = True) -> list[tuple[float, float]]:
        return _recon_rects_px(
            self._measures(),
            barlines=[300, 780],
            hbars=hbars,
            seg_bars=[300, 780] if with_seg else None,
            head_xs=[200, 900] if with_seg else None,
        )

    def test_a_run_of_whole_rests_with_an_hbar_on_the_page_becomes_one_rectangle(self) -> None:
        rects = self._rects(hbars=[(340, 740)])
        self.assertEqual(len(rects), 5)
        self.assertLess(abs(rects[0][1] - 300), 4.0, f"bar 1 ends at {rects[0][1]}, expected 300")
        for index in (1, 2, 3):
            self.assertEqual(rects[index], rects[1], "the three rest bars must share the multirest's rectangle")
        self.assertLess(abs(rects[1][0] - 300), 4.0)
        self.assertLess(abs(rects[1][1] - 780), 4.0, f"multirest ends at {rects[1][1]}, expected 780")
        self.assertLess(abs(rects[4][0] - 780), 4.0)
        self.assertLess(abs(rects[4][1] - 1100), 6.0)

    def test_the_same_run_without_an_hbar_is_not_folded(self) -> None:
        rects = self._rects(hbars=[])
        self.assertGreater(len({rects[1], rects[2], rects[3]}), 1, f"no image evidence, so no fold: {rects}")

    def test_without_a_segmentation_file_the_hbar_changes_nothing(self) -> None:
        with_bar = self._rects(hbars=[(340, 740)], with_seg=False)
        without_bar = self._rects(hbars=[], with_seg=False)
        self.assertEqual(with_bar, without_bar)
        self.assertEqual(len(set(with_bar)), 5)


class ReconcileDropTests(unittest.TestCase):
    """Bar 3 is a rest the XML has but this line does not print: the line has one barline fewer than measures."""

    def _rects(self, *, hbars: list[tuple[int, int]]) -> list[tuple[float, float]]:
        return _recon_rects_px(
            [_recon_measure(1, notes=1), _recon_measure(2, notes=1), _recon_measure(3, rest=True)],
            barlines=[560],
            hbars=hbars,
            seg_bars=[560],
            head_xs=[300, 800],
        )

    def test_a_rest_with_no_printed_slot_shares_its_neighbours_rectangle(self) -> None:
        rects = self._rects(hbars=[])
        self.assertEqual(len(rects), 3)
        self.assertLess(abs(rects[0][1] - 560), 4.0, f"bar 1 ends at {rects[0][1]}, expected 560")
        self.assertEqual(rects[2], rects[1], "the unprinted rest rides on the bar before it")
        self.assertLess(abs(rects[1][0] - 560), 4.0)
        self.assertLess(abs(rects[1][1] - 1100), 6.0)

    def test_it_does_not_ride_on_a_slot_that_holds_a_multirest_bar(self) -> None:
        # An H-bar after bar 2's notes means a rest is printed there: bar 3 must keep a rectangle of its own.
        rects = self._rects(hbars=[(880, 1040)])
        self.assertEqual(len(rects), 3)
        self.assertNotEqual(rects[2], rects[1])


class ReconcileGapTests(unittest.TestCase):
    """The page prints a multirest between bars 1 and 2 that the XML has no measure for."""

    def _rects(self, *, head_in_gap: bool = False) -> list[tuple[float, float]]:
        return _recon_rects_px(
            [_recon_measure(1, notes=1), _recon_measure(2, notes=1), _recon_measure(3, notes=1)],
            barlines=[300, 560, 860],
            hbars=[(340, 520)],
            seg_bars=[300, 560, 860],
            head_xs=[200, 700, 980] + ([330] if head_in_gap else []),
        )

    def test_a_printed_multirest_with_no_measure_is_skipped_and_the_next_bars_land_on_their_barlines(self) -> None:
        rects = self._rects()
        self.assertEqual(len(rects), 3)
        self.assertLess(abs(rects[0][1] - 300), 4.0, f"bar 1 ends at {rects[0][1]}, expected 300")
        self.assertLess(abs(rects[1][0] - 560), 4.0, f"bar 2 starts at {rects[1][0]}, expected 560")
        self.assertLess(abs(rects[1][1] - 860), 4.0, f"bar 2 ends at {rects[1][1]}, expected 860")
        self.assertLess(abs(rects[2][0] - 860), 4.0)
        self.assertLess(abs(rects[2][1] - 1100), 6.0)

    def test_a_notehead_in_the_slot_means_it_is_not_a_bare_multirest(self) -> None:
        rects = self._rects(head_in_gap=True)
        self.assertEqual(len(rects), 3)
        # Nothing is skipped: bar 1 does not end at the first confirmed barline, as it would after a skip.
        self.assertGreater(abs(rects[0][1] - 300), 4.0, f"bar 1 ends at {rects[0][1]}")


class ReconcilePlaceBarlinesByHeadsTests(unittest.TestCase):
    """Three two-note bars; only the barline after bar 2 is detected, so the DP has to invent the first one."""

    def _rects(self, *, last_bar_notes: int = 2) -> list[tuple[float, float]]:
        return _recon_rects_px(
            [_recon_measure(1, notes=2), _recon_measure(2, notes=2), _recon_measure(3, notes=last_bar_notes)],
            barlines=[560],
            seg_bars=[560],
            # bar 1: 200, 240; bar 2: 300, 450; bar 3: 700, 900 (each head 12 px wide)
            head_xs=[200, 240, 300, 450, 700, 900],
        )

    def test_a_missing_barline_goes_just_before_the_next_bars_first_notehead(self) -> None:
        rects = self._rects()
        self.assertEqual(len(rects), 3)
        # Bar 2's first head is centred at 300 and 12 px wide: its left edge is 294, and the barline
        # sits 1.3 staff spaces before that edge: 275.8 for the 14 px spaces drawn. The staff finder reads
        # them as about 13.2 px, which puts the barline a little over a pixel further right.
        self.assertLess(abs(rects[0][1] - 275.8), 2.0, f"bar 1 ends at {rects[0][1]}, expected 275.8")
        self.assertEqual(rects[1][0], rects[0][1])
        self.assertLess(abs(rects[1][1] - 560), 4.0)

    def test_the_barline_stays_where_the_dp_put_it_when_the_head_count_disagrees_with_the_xml(self) -> None:
        # The XML now has seven notes where homr found six heads: no basis to move anything.
        rects = self._rects(last_bar_notes=3)
        self.assertEqual(len(rects), 3)
        self.assertGreater(abs(rects[0][1] - 275.8), 20.0, f"bar 1 ends at {rects[0][1]}")


class RunHomrSegmentationIntegrationTests(unittest.TestCase):
    STAFF_ROW = "staff 0.4917 0.445 0.85 0.14\n"

    def _run(self, sidecar) -> tuple[str, str | None, Path]:
        """Run run_homr with homr itself and the sidecar replaced by fakes."""
        directory = tempfile.TemporaryDirectory(prefix="clarinet-homr-run-")
        self.addCleanup(directory.cleanup)
        project = Path(directory.name) / "song"
        pages = project / "pages"
        pages.mkdir(parents=True)
        page = pages / "page-1.png"
        BuildHomrMeasureMapTests._draw_synthetic_score_png(self, page, barlines=[540, 720])  # type: ignore[arg-type]
        homr = Path(directory.name) / "Scripts" / "homr.exe"
        homr.parent.mkdir()
        homr.write_bytes(b"")

        measures = "".join(
            f'<measure number="{n}">' + ('<attributes><divisions>1</divisions></attributes>' if n == 1 else "")
            + "".join('<note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration></note>' for _ in range(4))
            + "</measure>"
            for n in (1, 2)
        )

        def fake_page(png_path, job, timeout_seconds):
            xml = png_path.with_suffix(".musicxml")
            xml.write_bytes(homr_page_xml(measures))
            txt = png_path.with_suffix(".txt")
            txt.write_text(self.STAFF_ROW, encoding="utf-8")
            return xml, txt

        with (
            mock.patch.object(server, "ensure_homr_ready"),
            mock.patch.object(server, "HOMR", homr),
            mock.patch.object(server, "run_homr_page", side_effect=fake_page),
            mock.patch.object(server.subprocess, "run", side_effect=sidecar),
        ):
            xml_name, map_name = server.run_homr(project, [page], "clarinet3")
        return xml_name, map_name, project

    @staticmethod
    def _boundary_px(project: Path) -> float:
        payload = json.loads((project / "measure-map.json").read_text(encoding="utf-8"))
        rect = payload["measures"][0]["rect"]
        return (rect["x"] + rect["width"]) * 1200

    def test_a_failing_sidecar_still_builds_the_map_the_old_way(self) -> None:
        xml_name, map_name, project = self._run(FileNotFoundError("no python"))
        self.assertEqual(xml_name, "clarinet3.musicxml")
        self.assertEqual(map_name, "measure-map.json")
        self.assertFalse(list((project / "pages").glob("*.homr-seg.json")))
        self.assertLess(abs(self._boundary_px(project) - 540.0), 4.0)
        self.assertIn("segmentation: skipped", (project / "clarinet3-homr.log").read_text(encoding="utf-8"))

    def test_a_working_sidecar_feeds_the_alignment_of_the_original_page(self) -> None:
        seg = _seg(bars=[_seg_bar(720.0, y=178.0, w=3.0, h=56.0)])
        seen: list[list[str]] = []

        def sidecar(command, **kwargs):
            seen.append(list(command))
            Path(command[-1]).write_text(json.dumps(seg), encoding="utf-8")
            return server.subprocess.CompletedProcess(command, 0, "", "")

        _, map_name, project = self._run(sidecar)
        self.assertEqual(map_name, "measure-map.json")
        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0][3], str(project / "pages" / "page-1.png"))  # the original page, not the work copy
        self.assertTrue((project / "pages" / "page-1.homr-seg.json").is_file())
        self.assertLess(abs(self._boundary_px(project) - 720.0), 4.0)
        self.assertIn("segmentation: ok", (project / "clarinet3-homr.log").read_text(encoding="utf-8"))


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
