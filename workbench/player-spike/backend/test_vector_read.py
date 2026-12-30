#!/usr/bin/env python3
"""Reads little scores drawn by vector_sheet.py. Needs the PDF reader's own Python: test-windows.ps1 -PdfReaderPython."""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest import mock

if not importlib.util.find_spec("pymupdf") or not importlib.util.find_spec("fontTools"):
    raise unittest.SkipTest("PyMuPDF and fontTools are not in this Python; run these with the PDF reader's own")

import pymupdf

from vector_read.mxl import Writer
from vector_read.read import read
from vector_sheet import Sheet, spell

TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-vector-read-")
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SPEC = importlib.util.spec_from_file_location("clarinet_vector_read_server_under_test", Path(__file__).with_name("server.py"))
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


class Reading(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def read(self, sheet: Sheet):
        return read(sheet.save(self.dir / "part.pdf"))

    def tune(self, signs: str = "smufl") -> Sheet:
        """G major, 4/4: quarters, beamed eighths, a dotted half, rests, an F that the key sharpens."""
        s = Sheet(signs)
        s.staff(100)
        s.sign("acc.sharp", 68, 8)
        s.time(78, 4, 4)
        s.note(100, 3), s.note(125, 8), s.sign("rest.quarter", 150, 4), s.note(175, 1)
        s.bar(200)
        a, b = s.note(210, 2, up=True), s.note(225, 3, up=True)
        s.beam(a, b, 9.2)
        s.note(250, 4, "half")
        s.sign("dot", 260, 5)
        s.bar(290)
        s.note(300, -2), s.note(330, 10, "half"), s.sign("rest.eighth", 360, 4), s.note(385, 5, flag=1)
        s.bar(420)
        s.note(450, 4, "whole")
        s.final()
        return s

    TUNE = ["A4/1 F#5/1 rest/1 F#4/1", "G4/0.5 A4/0.5 B4/3", "C4/1 A5/2 rest/0.5 C5/0.5", "B4/4"]


class NotesTest(Reading):
    def test_reads_a_tune_whatever_its_signs_are_made_of(self) -> None:
        for signs in ("smufl", "unknown", "outlines"):  # codes that say what they are, codes that say nothing, no font at all
            with self.subTest(signs):
                score = self.read(self.tune(signs))
                self.assertEqual(spell(score), self.TUNE)
                self.assertEqual((score.kind, score.doubtful, score.issues), ("vector", [], []))

    def test_a_page_stored_on_its_side_reads_the_same(self) -> None:
        upright, turned = self.tune().doc, pymupdf.open()
        page = turned.new_page(width=842, height=595)
        page.show_pdf_page(page.rect, upright, 0, rotate=90)
        page.set_rotation(90)
        turned.save(self.dir / "turned.pdf")
        self.assertEqual(spell(read(self.dir / "turned.pdf")), self.TUNE)

    def test_a_tie_joins_and_a_slur_does_not(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 5, "half", up=False), s.note(180, 5, "half", up=False)
        s.curve(107, 179, 6.3)
        s.bar(250)
        s.note(270, 5, "half", up=False), s.note(350, 6, "half", up=False)
        s.curve(273, 353, 8.6)
        s.final()
        score = self.read(s)
        self.assertEqual(spell(score), ["C5/2 ~C5/2", "C5/2 D5/2"])
        self.assertEqual([len(e.slurs) for b in score.bars for e in b.events], [0, 0, 1, 1])

    def test_a_dashed_slur_is_a_slur_and_says_so(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 5), s.note(150, 6), s.note(200, 5), s.note(250, 5)
        shape = s.page.new_shape()  # both in one path; the second joins two equal notes
        for x0, x1, step in ((103, 153, 8), (203, 253, 8)):
            shape.draw_bezier((x0, s.y(step)), (x0 + 15, s.y(step + 3)), (x1 - 15, s.y(step + 3)), (x1, s.y(step)))
        shape.finish(color=(0, 0, 0), fill=None, width=0.5, dashes="[2 2] 0")
        shape.commit()
        s.final()
        score = self.read(s)
        self.assertEqual(spell(score), ["C5/1 D5/1 C5/1 C5/1"])  # no tie
        self.assertEqual([(a.onset, b.onset) for a, b in score.slur_ends.values()], [(0, 1), (2, 3)])
        Writer(score).write(self.dir / "out.musicxml", "", "")
        starts = [e for e in ET.parse(self.dir / "out.musicxml").getroot().iter("slur") if e.get("type") == "start"]
        self.assertEqual([e.get("line-type") for e in starts], ["dashed", "dashed"])

    def test_a_long_rest_counts_its_bars_and_the_printed_number_is_checked(self) -> None:
        def sheet(number: int) -> Sheet:
            s = Sheet()
            s.staff(100)
            s.time(68, 4, 4)
            s.page.draw_rect((110, 107.5, 250, 112.5), color=None, fill=(0, 0, 0))
            s.sign("digit.8", 175, 10.5)
            s.bar(300)
            s.note(350, 4, "whole")
            s.final()
            s.staff(200)
            s.text(50, 192, str(number), 8)
            s.note(300, 4, "whole")
            s.final()
            return s
        score = self.read(sheet(10))
        self.assertEqual([(b.number, b.count) for b in score.bars], [(1, 8), (9, 1), (10, 1)])
        self.assertEqual(score.doubtful, [])
        from vector_read.boxes import measure_map
        for measure in measure_map(score)["measures"][:8]:
            stop, = measure["noteStops"]
            self.assertEqual(stop["span"], 8)
            self.assertIsNone(stop["glyphs"][0]["pitch"])
        score = self.read(sheet(11))
        self.assertEqual([b.issues for b in score.bars], [[], [], ["the page says bar 11, counted 10"]])

    def test_a_bar_that_does_not_add_up_is_pointed_out(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 4, "whole")
        s.bar(150)
        s.note(200, 3), s.note(250, 3), s.note(300, 3)
        s.bar(350)
        s.note(400, 4, "whole")
        s.final()
        self.assertEqual([b.issues for b in self.read(s).bars], [[], ["adds up to 3 of 4 quarters"], []])

    def test_an_accidental_in_brackets_counts_and_an_unknown_sign_in_its_place_is_pointed_out(self) -> None:
        def sheet(sign: str, x: float) -> Sheet:
            s = Sheet("unknown")
            s.staff(100)
            s.time(68, 4, 4)
            s.sign(sign, x, 4)
            s.note(125, 4, "whole")
            s.final()
            return s
        score = self.read(sheet("(flat)", 112))
        self.assertEqual((spell(score), score.doubtful), (["Bb4/4"], []))
        score = self.read(sheet("blob", 118))
        self.assertEqual(spell(score), ["B4/4"])
        self.assertRegex(score.bars[0].issues[0], "unknown sign in front of a note")

    def test_a_rest_pushed_aside_by_a_cue_is_told_by_its_own_little_line(self) -> None:
        for hangs, bar in ((True, "rest/4 cue F5/4"), (False, None)):  # a whole rest hangs from it; a half rest would sit on it
            with self.subTest(hangs=hangs):
                s = Sheet()
                s.staff(100)
                s.time(68, 4, 4)
                for x in (100, 150, 200, 250):
                    s.note(x, 3)
                s.bar(300)
                s.note(340, 8, "whole", size=0.65)
                y = s.y(3)  # between two lines of the staff
                s.at("rest.block", 362, y if hangs else y - 2.7)
                s.page.draw_line((361, y), (369, y), width=0.5)
                s.final()
                score = self.read(s)
                self.assertEqual(spell(score)[1] if hangs else score.bars[1].issues, bar if hangs else ["adds up to 6 of 4 quarters"])

    def test_small_notes_are_a_cue_when_they_have_a_time_of_their_own(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(90, 1, "half", up=False), s.note(130, 2, "half", up=False)  # over it someone else plays four quarters
        for x, step in ((90, 8), (110, 8), (131 + 1.18 * 5, 1), (155, 8)):  # the third had to step aside
            s.note(x, step, up=True, size=0.65)
        s.bar(175)
        s.note(190, 3, "half"), s.at("rest.block", 230, s.y(4) - 2.7)  # sits on the middle line: a half rest
        s.note(230, 9, "half", up=True, size=0.65)
        s.bar(265)
        s.note(280, 8, "half", up=False, size=0.65)  # here the rest had to step aside, with a little line of its own
        s.at("rest.block", 288, s.y(5) - 2.7), s.page.draw_line((287, s.y(5)), (295, s.y(5)), width=0.5)
        s.note(315, 3), s.sign("rest.quarter", 340, 4)
        s.bar(365)
        s.note(380, 3, "half"), s.note(415, 5, flag=1, up=True, size=0.65), s.note(427, 4, "half")  # and this one is an ornament
        s.bar(445)
        s.note(455, 3, "half"), s.note(480, 5, flag=1), s.note(488.5, 5, flag=1, up=True, size=0.65)  # so is this, close behind another note
        s.note(500, 5, flag=1), s.note(516, 3)
        s.final()
        score = self.read(s)
        self.assertEqual(spell(score), ["F4/2 G4/2 cue F5/1 cue F5/1 cue F4/1 cue F5/1", "A4/2 rest/2 cue G5/2",
                                        "rest/2 A4/1 rest/1 cue F5/2", "A4/2 grace C5/0.5 B4/2", "A4/2 C5/0.5 grace C5/0.5 C5/0.5 A4/1"])
        self.assertEqual(score.doubtful, [])

    def test_the_other_note_of_a_trill_is_not_played(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 7, "half"), s.sign("trill", 100, 12), s.sign("head.black", 116, 8, 0.65)  # a small head without a stem
        s.note(200, 3, "half"), s.curve(103, 203, 12)
        s.bar(260)
        s.note(280, 7, "half"), s.sign("trill", 280, 12), s.sign("head.black", 296, 8, 0.65)
        s.note(340, 2, flag=1, up=True, size=0.65), s.note(352, 3, "half")  # an ornament in the same bar is
        s.bar(400)
        s.note(420, 5, flag=1, up=True, size=0.65), s.note(420 + 0.65 * 5.9 + 2, 5), s.note(450, 5), s.note(480, 5, "half")  # and so is one that sits tight
        s.final()
        score = self.read(s)
        self.assertEqual(spell(score), ["E5/2 A4/2 cue F5/1", "E5/2 grace G4/0.5 A4/2 cue F5/1", "grace C5/0.5 C5/1 C5/1 C5/2"])
        self.assertEqual((score.doubtful, len(score.slur_ends), score.lost_slurs), ([], 1, []))

    def test_a_cue_steps_aside_for_a_whole_note(self) -> None:
        for step, up in ((3, True), (9, False)):  # its stem would run through the head
            with self.subTest(up=up):
                s = Sheet()
                s.staff(100)
                s.time(68, 4, 4)
                s.note(100 if up else 109, step, up=up, size=0.65), s.note(105 if up else 100, 6, "whole")
                for x in (150, 200, 250):
                    s.note(x, step, up=up, size=0.65)
                s.final()
                score = self.read(s)
                self.assertEqual(spell(score), ["D5/4" + (" cue A4/1" if up else " cue G5/1") * 4])
                self.assertEqual(score.doubtful, [])

    def test_a_hairpin_may_be_hardly_longer_than_a_head(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 3, "whole"), s.bar(200), s.note(210, 3, "whole")
        for x0, x1, opens in ((180, 186.5, True), (300, 340, False)):
            left, right = (0, 2) if opens else (2, 0)
            for side in (-1, 1):
                s.page.draw_line((x0, 135 + side * left), (x1, 135 + side * right), width=0.6)
        s.final()
        self.assertEqual([[kind for _, kind, _ in bar.wedges] for bar in self.read(s).bars], [["crescendo", "stop"], ["diminuendo", "stop"]])

    def test_a_dynamic_close_behind_a_bar_line_belongs_to_the_bar_it_stands_in(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 3, "whole"), s.bar(200), s.note(206, 3, "whole")
        s.sign("dyn.m", 196.5, -6), s.sign("dyn.f", 203.5, -6)
        s.final()
        self.assertEqual([[mark for _, mark in bar.dynamics] for bar in self.read(s).bars], [[], ["mf"]])

    def test_dynamics_printed_on_top_of_each_other_are_not_one_longer_mark(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 3, "whole")
        for name, x in (("dyn.f", 100), ("dyn.p", 100.5), ("dyn.f", 160), ("dyn.p", 167)):
            s.sign(name, x, -6)
        s.final()
        self.assertEqual([mark for _, mark in self.read(s).bars[0].dynamics], ["f", "p", "fp"])

    def test_two_voices_on_one_head(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 3, 4)
        s.note(90, 7, "half", up=True), s.note(90, 7, "half", up=False), s.sign("dot", 98, 7)  # the dot is meant for the lower voice only
        s.note(140, 8, up=True)
        s.bar(170)
        s.time(176, 4, 4)
        for up in (True, False):  # both voices print their two dots, on the same spot
            s.note(200, 7, "half", up=up), s.sign("dot", 208, 7), s.sign("dot", 211.5, 7)
        s.sign("rest.eighth", 260, 4)
        s.final()
        score = self.read(s)
        self.assertEqual(spell(score), ["E5/2 F5/1 E5/3", "E5/3.5 rest/0.5 E5/3.5"])
        self.assertEqual(score.doubtful, [])

    def test_two_voices_set_far_apart(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 3, 4)
        s.note(90, 7, up=True), s.note(100, 12, "half", up=False), s.sign("dot", 109, 13)  # room for the ledger lines
        s.note(130, 8, up=True), s.note(160, 6, up=True)
        s.bar(190)
        s.time(196, 2, 4)
        s.note(220, 3, flag=1, up=True), s.note(232.5, 6, flag=1, up=False)  # room for the flag
        s.sign("rest.eighth", 260, 4), s.sign("rest.quarter", 290, 4)
        s.final()
        score = self.read(s)
        self.assertEqual(spell(score), ["E5/1 F5/1 D5/1 C6/3", "A4/0.5 rest/0.5 rest/1 D5/0.5"])
        self.assertEqual(score.doubtful, [])

    def test_a_cue_in_unison_does_not_silence_the_note_of_this_part(self) -> None:
        for up in (False, True):  # the stem of this part; the small head lies on top of the large one
            for shift in (0, 0.8):
                with self.subTest(up=up, shift=shift):
                    s = Sheet()
                    s.staff(100)
                    s.time(68, 3, 4)
                    s.note(100, 5, up=up), s.note(150, 6, up=up)
                    s.note(200, 5, flag=1, up=up), s.sign("rest.eighth", 224, 4)
                    s.note(100 + shift, 5, up=not up, size=0.65), s.note(150 + shift, 6, up=not up, size=0.65)
                    end, stems = (0.5, 0.05) if up else (11.5, 0.65 * 1.18 - 0.05)
                    for k in range(3):  # and goes on in a triplet
                        x = 200 + shift + 16 * k
                        s.sign("head.black", x, 5 + k, 0.65), s.page.draw_line((x + 5 * stems, s.y(5 + k)), (x + 5 * stems, s.y(end)), width=0.6)
                    s.beam(200 + shift + 5 * stems, 232 + shift + 5 * stems, end), s.sign("tuplet.3", 217 + shift, -3 if up else 13)
                    s.final()
                    score = self.read(s)
                    self.assertEqual(spell(score), ["C5/1 D5/1 C5/0.5 rest/0.5 cue C5/1 cue D5/1 cue C5/0.333333 cue D5/0.333333 cue E5/0.333333"])
                    self.assertEqual(score.doubtful, [])

    def test_a_cue_whose_time_is_not_understood_stays_silent_all_the_same(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 5), s.note(150, 5), s.note(200, 5), s.note(250, 5)
        s.note(100, 9, up=True, size=0.65), s.note(130, 9, up=True, size=0.65), s.note(200, 9, up=True, size=0.65)  # something is missing
        s.final()
        score = self.read(s)
        self.assertEqual(spell(score), ["C5/1 C5/1 C5/1 C5/1 cue G5/1 cue G5/1 cue G5/1"])
        self.assertEqual(score.doubtful, [])  # what this part plays is complete

    def test_a_dot_halfway_down_a_stem_is_no_staccato(self) -> None:
        for own_code in ("smufl", "unknown"):  # a font that says which dot it is, and one that does not
            with self.subTest(own_code):
                s = Sheet(own_code)
                s.staff(100)
                s.time(68, 4, 4)
                s.note(100, 3, up=True, size=0.65), s.sign("dot", 108.5, 3, 0.65)  # the dot of the cue comes to lie below the next head
                s.note(106, 8, "half", up=False), s.sign("dot", 114, 9)
                s.note(170, 3, flag=1, up=True, size=0.65), s.note(200, 3, up=True, size=0.65), s.note(280, 3, up=True, size=0.65)
                s.note(286, 7, up=False)
                s.final()
                score = self.read(s)
                self.assertEqual(spell(score), ["F5/3 E5/1 cue A4/1.5 cue A4/0.5 cue A4/1 cue A4/1"])
                self.assertEqual([e.marks for e in score.bars[0].events], [[]] * 6)

    def test_a_cue_in_triplets_does_not_take_the_rest_of_this_part_with_it(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 3, 4)
        s.note(100, 3), s.note(150, 3)
        s.note(200, 3, flag=1, up=False), s.sign("rest.eighth", 228, 4)
        s.sign("rest.eighth", 200, 12, 0.65), s.sign("rest.eighth", 216, 12, 0.65), s.note(233, 9, flag=1, up=True, size=0.65)
        s.sign("tuplet.3", 216, 17)
        for x0, x1, tip in ((200, 213, 200), (222, 237, 237)):
            s.page.draw_line((x0, s.y(17.5)), (x1, s.y(17.5)), width=0.5), s.page.draw_line((tip, s.y(17.5)), (tip, s.y(16.5)), width=0.5)
        s.final()
        score = self.read(s)
        own = [(e.kind, float(e.onset), float(e.length)) for e in sorted(score.bars[0].events, key=lambda e: e.onset) if not e.small]
        self.assertEqual(own, [("note", 0, 1), ("note", 1, 1), ("note", 2, 0.5), ("rest", 2.5, 0.5)])
        self.assertEqual([(e.cue, round(float(e.onset), 2)) for e in score.bars[0].events if e.small and e.kind == "note"], [(True, 2.67)])
        self.assertEqual(score.doubtful, [])

    def test_small_notes_next_to_a_full_bar_of_rest_stay_silent(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        for x in (100, 150, 200, 250):
            s.note(x, 3)
        s.bar(300)
        s.note(320, 8, "half", up=True, size=0.65), s.note(400, 8, "half", up=True, size=0.65)
        s.final()
        self.assertEqual(spell(self.read(s))[1], "cue F5/2 cue F5/2")


class MarksTest(Reading):
    def tempo(self, *words: str, signs: str = "smufl", at: float = 78, unit: str = "note.quarter"):
        s = Sheet(signs)
        s.staff(100)
        s.time(78, 4, 4)
        s.note(100, 4, "whole")
        s.bar(250)
        s.note(300, 4, "whole")
        s.final()
        x = at
        for w in words:
            if w == "NOTE":
                s.at(unit, x + 1, 80, 0.7)
                x += 7
            else:
                x = s.text(x, 80, w)
        score = self.read(s)
        return [(k, t.unit, t.count, t.bpm) for k, b in enumerate(score.bars) for t in b.tempos], score

    def test_a_tempo_belongs_to_the_bar_its_line_of_text_begins_in(self) -> None:
        self.assertEqual(self.tempo("NOTE", " = 96")[0], [(0, "quarter", 96, 96)])
        self.assertEqual(self.tempo("Tempo di Marcia ", "NOTE", " = ca. 120", at=190)[0], [(0, "quarter", 120, 120)])
        self.assertEqual(self.tempo("NOTE", "=120-126", at=262)[0], [(1, "quarter", 123, 123)])

    def test_the_player_gets_quarter_notes_a_minute(self) -> None:
        found, score = self.tempo("NOTE", " = 108", unit="note.half")
        self.assertEqual(found, [(0, "half", 108, 216)])
        Writer(score).write(self.dir / "out.musicxml", "x")
        first = ET.parse(self.dir / "out.musicxml").getroot().find("part/measure")
        self.assertEqual([e.tag for e in first if e.tag in ("direction", "note")], ["direction", "note"])
        self.assertEqual((first.findtext("direction/direction-type/metronome/beat-unit"), first.findtext("direction/direction-type/metronome/per-minute"),
                          first.find("direction/sound").get("tempo")), ("half", "108", "216"))

    def test_a_tempo_whose_number_is_only_drawn_is_pointed_out(self) -> None:
        found, score = self.tempo("NOTE", signs="outlines")
        self.assertEqual(found, [])
        self.assertIn("a tempo is printed here, its number could not be read", score.bars[0].issues)

    def test_dynamic_letters_side_by_side_are_one_mark(self) -> None:
        s = self.tune()
        s.sign("dyn.m", 100, -6), s.sign("dyn.f", 107, -6), s.sign("dyn.p", 210, -6)
        score = self.read(s)
        self.assertEqual([[m for _, m in b.dynamics] for b in score.bars], [["mf"], ["p"], [], []])


    def test_letters_hairpins_and_marks_around_the_notes(self) -> None:
        s = self.tune()
        s.page.draw_rect((203, 70, 217, 84), width=0.8)
        s.text(206, 81, "A", 12)
        s.sign("fermata", 147, 9.5)  # over the rest in bar 1
        s.page.draw_line((211, 128), (260, 125), width=0.6), s.page.draw_line((211, 128), (260, 131), width=0.6)
        s.page.draw_line((126, 91), (131, 91), width=0.6)  # a tenuto drawn as a stroke over the F
        score = self.read(s)
        self.assertEqual([b.rehearsals for b in score.bars], [[], ["A"], [], []])
        self.assertEqual([[kind for _, kind, _ in b.wedges] for b in score.bars], [[], ["crescendo", "stop"], [], []])
        self.assertEqual([e.marks for e in score.bars[0].events], [[], ["art.tenuto"], ["fermata"], []])
        Writer(score).write(self.dir / "out.musicxml", "x")
        measures = ET.parse(self.dir / "out.musicxml").getroot().findall("part/measure")
        self.assertEqual([e.tag for m in measures[:2] for e in m.iter() if e.tag in ("tenuto", "fermata", "rehearsal", "wedge")],
                         ["tenuto", "fermata", "rehearsal", "wedge", "wedge"])
        self.assertEqual(spell(score), self.TUNE)


class WordsTest(Reading):
    def words(self, sheet: Sheet) -> list[tuple]:
        """Every text in the file: its bar, the quarters before it, its side, what it says, and the tempo number behind it."""
        Writer(self.read(sheet)).write(self.dir / "out.musicxml", "x")
        found, divisions = [], 1
        for measure in ET.parse(self.dir / "out.musicxml").getroot().findall("part/measure"):
            now = 0
            for e in measure:
                divisions = int(e.findtext("divisions", divisions))
                if e.tag == "note" and e.find("chord") is None and e.find("grace") is None:
                    now += int(e.findtext("duration"))
                elif e.find("direction-type/words") is not None:
                    number = e.findtext("direction-type/metronome/per-minute")
                    found.append((int(measure.get("number")), now / divisions, e.get("placement"), e.findtext("direction-type/words"), *([number] if number else [])))
        return found

    def two_lines(self) -> Sheet:
        """Eight staff spaces between them, and nothing in between."""
        s = Sheet()
        for top in (100, 160):
            s.staff(top)
            s.note(100, 4, "whole")
            s.bar(300)
            s.note(320, 4, "whole")
            s.final()
        return s

    def test_words_stand_in_front_of_the_note_they_are_printed_at(self) -> None:
        s = self.tune()
        s.text(250, 90, "dolce"), s.text(301, 145, "cresc.")
        self.assertEqual(self.words(s), [(2, 1, "above", "dolce"), (3, 0, "below", "cresc.")])

    def test_far_from_the_staff_only_tempo_and_loudness_count(self) -> None:
        s = self.tune()
        s.text(210, 60, "Overture"), s.text(330, 60, "poco rit."), s.text(450, 160, "dim.")
        self.assertEqual(self.words(s), [(3, 1, "above", "poco rit."), (4, 0, "below", "dim.")])

    def test_words_in_front_of_a_tempo_number_are_one_mark_with_it(self) -> None:
        def tempo(before: str, behind: str, at: float) -> list[tuple]:
            s = self.tune()
            x = s.text(at, 85, before) if before else at
            s.at("note.quarter", x + 1, 85, 0.7)
            s.text(x + 8, 85, behind)
            return self.words(s)

        self.assertEqual(tempo("Con spirito ", " = 108", 172), [(1, 3, "above", "Con spirito", "108")])
        self.assertEqual(tempo("Allegro (", " = 100 ca.)", 196), [(2, 0, "above", "Allegro", "100")])  # begins just before the bar line
        self.assertEqual(tempo("", "=135", 210), [])
        self.assertEqual(tempo("poco rit. ", " = 60", 172), [(1, 3, "above", "poco rit.")])  # it slows down to that number

    def test_what_nobody_can_read_as_a_word_is_left_out(self) -> None:
        s = self.tune()
        s.text(210, 90, "a"), s.text(250, 90, "12"), s.text(300, 90, "\x10 B\x03C"), s.text(450, 90, "- * -")
        self.assertEqual(self.words(s), [])

    def test_words_over_a_long_rest_stand_at_its_beginning(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.note(100, 4, "whole")
        s.bar(130)
        s.page.draw_rect((150, 107.5, 290, 112.5), color=None, fill=(0, 0, 0))
        s.sign("digit.4", 217, 10.5)
        s.text(250, 85, "Calmando")
        s.bar(310)
        s.note(350, 4, "whole")
        s.final()
        self.assertEqual(self.words(s), [(2, 0, "above", "Calmando")])

    def test_sung_words_are_not_for_the_player(self) -> None:
        s = self.tune()
        for x, syllable in zip((100, 125, 175, 210, 250, 300), ("Glo", "ri", "in", "ex", "cel", "sis")):
            s.text(x, 145, syllable)
        s.text(330, 145, "dolce", font="tiit")
        self.assertEqual(self.words(s), [(3, 1, "below", "dolce")])

    def test_between_two_lines_tempo_belongs_below_and_loudness_above(self) -> None:
        s = self.two_lines()
        s.text(100, 141, "rall."), s.text(320, 145, "cresc.")
        self.assertEqual(self.words(s), [(2, 0, "below", "cresc."), (3, 0, "above", "rall.")])

    def test_words_keep_clear_of_low_notes(self) -> None:
        s = self.two_lines()
        s.top = 100
        s.note(200, -5)
        s.text(200, 147, "dolce")  # closer to the staff below, right under the low note above
        self.assertEqual(self.words(s)[0][2:], ("below", "dolce"))

    def test_words_behind_a_dynamic_are_one_mark_with_it(self) -> None:
        s = self.two_lines()
        s.top = 100
        s.sign("dyn.p", 318, -9)
        s.text(327, 146, "dolce")
        self.assertEqual(self.words(s), [(2, 0, "below", "dolce")])


class KindTest(Reading):
    def test_a_short_part_that_could_not_be_read_is_not_passed_off_as_read(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        blot = pymupdf.Pixmap(pymupdf.csGRAY, (0, 0, 8, 8))
        for bar in range(3):  # its notes are little pictures
            for note in range(4):
                s.page.insert_image((100 + 130 * bar + 28 * note, 108, 108 + 130 * bar + 28 * note, 114), pixmap=blot)
            s.bar(220 + 130 * bar)
        s.final()
        self.assertEqual(self.read(s).kind, "unclear")

    def test_a_page_whose_staves_are_not_seen_is_not_dropped_without_a_word(self) -> None:
        s = self.tune()
        s.new_page()
        for k in range(5):  # dashed staff lines: nothing the reader knows
            for x in range(50, 545, 9):
                s.page.draw_line((x, 100 + 5 * k), (x + 3, 100 + 5 * k), width=0.5)
        s.top = 100
        s.note(100, 3), s.note(200, 4)
        self.assertEqual(self.read(s).kind, "unclear")

    def test_a_drawn_page_without_staves_is_not_called_a_scan(self) -> None:
        doc = pymupdf.open()
        doc.new_page().draw_line((50, 100), (545, 100))  # percussion on one line
        doc.save(self.dir / "drum.pdf")
        self.assertEqual(read(self.dir / "drum.pdf").kind, "unclear")

    def test_a_page_of_words_among_the_music_is_no_reason_for_doubt(self) -> None:
        s = self.tune()
        s.new_page()
        s.text(100, 100, "Notes for the player")
        self.assertEqual(self.read(s).kind, "vector")

    def test_no_rest_lasts_a_thousand_bars(self) -> None:
        s = Sheet()
        s.staff(100)
        s.time(68, 4, 4)
        s.page.draw_rect((110, 107.5, 250, 112.5), color=None, fill=(0, 0, 0))
        for k in range(6):
            s.sign("digit.9", 150 + 8 * k, 10.5)
        s.bar(300)
        s.note(350, 4, "whole")
        s.final()
        score = self.read(s)
        self.assertEqual([bar.count for bar in score.bars], [1, 1])
        self.assertRegex(score.bars[0].issues[0], r"a rest of 9+ bars\?")

    def test_a_scan_has_nothing_to_read(self) -> None:
        picture = self.tune().page.get_pixmap(dpi=100)
        doc = pymupdf.open()
        doc.new_page().insert_image((0, 0, 595, 842), pixmap=picture)
        doc.save(self.dir / "scan.pdf")
        self.assertEqual(read(self.dir / "scan.pdf").kind, "scan")

    def test_one_scanned_page_among_drawn_ones_is_not_passed_over(self) -> None:
        s = self.tune()
        picture = s.page.get_pixmap(dpi=60)
        s.doc.new_page().insert_image((0, 0, 595, 842), pixmap=picture)
        self.assertEqual(self.read(s).kind, "unclear")

    def test_staves_that_sound_together_are_a_score(self) -> None:
        s = self.tune()
        s.staff(150)
        s.note(300, 4, "whole")
        s.final()
        self.assertEqual(self.read(s).kind, "vector")
        s.page.draw_line((50, 100), (50, 170), width=0.8)
        self.assertEqual(self.read(s).kind, "score")


class ImportTest(Reading):
    """The whole way: the server, the reader as a process of its own, and the files a song ends up with."""

    def song(self, pdf: Path) -> Path:
        song = self.dir / "0123456789abcdef"
        song.mkdir()
        pdf.replace(song / "clarinet3-original.pdf")
        server.atomic_json(song / "manifest.json", {"id": song.name, "title": "曲名 Tune", "instrument": "cello", "partPdf": "clarinet3-original.pdf", "status": "queued"})
        return song

    def process(self, song: Path, recognizer) -> dict:
        with (mock.patch.object(server, "pdf_reader_python", lambda: Path(sys.executable)), mock.patch.object(server, "run_homr", recognizer),
              mock.patch.object(server, "render_pdf", mock.Mock(return_value=["pages/page-1.png"]))):
            server.process_song(song)
        return server.load_manifest(song)

    def test_a_drawn_part_becomes_a_song_without_the_recognizer(self) -> None:
        song = self.song(self.tune().save(self.dir / "part.pdf"))
        recognizer = mock.Mock()
        manifest = self.process(song, recognizer)
        recognizer.assert_not_called()
        self.assertEqual((manifest["status"], manifest["error"], manifest["musicXml"], manifest["measureMap"]), ("review", None, "clarinet3.musicxml", "measure-map.json"))
        root = ET.parse(song / "clarinet3.musicxml").getroot()
        self.assertEqual((root.findtext("work/work-title"), root.findtext("part-list/score-part/part-name")), ("曲名 Tune", "Cello"))
        boxes = json.loads((song / "measure-map.json").read_text(encoding="utf-8"))
        self.assertEqual((boxes["source"], len(boxes["measures"]), len(root.findall("part/measure"))), ("pdf-vector-v1", 4, 4))
        self.assertEqual(json.loads((song / "clarinet3-reader.log").read_text(encoding="utf-8")), {"kind": "vector", "bars": 4, "doubtful": [], "issues": []})

    def test_stops_use_the_actual_glyph_contours_and_keep_rests(self) -> None:
        from vector_read.boxes import measure_map
        score = self.read(self.tune())
        bars = measure_map(score)["measures"]
        stops = bars[0]["noteStops"]
        self.assertEqual([s["beat"] for s in stops], [0, 1, 2, 3])
        self.assertIsNone(stops[2]["glyphs"][0]["pitch"])
        self.assertTrue(stops[2]["glyphs"][0]["path"].startswith("M"))
        head = stops[0]["glyphs"][0]
        self.assertEqual(head["path"].count("M"), 1)
        self.assertEqual(bars[1]["noteStops"][-1]["glyphs"][0]["path"].count("M"), 2)
        page = score.pages[0]
        rect = bars[0]["rect"]
        sign = score.bars[0].events[0].heads[0].sign
        self.assertAlmostEqual((rect["x"] + rect["width"] * head["x"]) * page.width, sign.cx)
        self.assertAlmostEqual((rect["y"] + rect["height"] * head["y"]) * page.height, sign.cy)
        score.bars[0].issues.append("ambiguous")
        self.assertNotIn("noteStops", measure_map(score)["measures"][0])

    def test_letters_xml_cannot_hold_are_left_out(self) -> None:
        s = self.tune()
        score = self.read(s)
        score.bars[1].rehearsals.append("B\x10\x03")
        Writer(score).write(self.dir / "out.musicxml", "Tune\x01 \ufffe\U0001d11e", "Cello\x00")
        root = ET.parse(self.dir / "out.musicxml").getroot()
        self.assertEqual((root.findtext("work/work-title"), root.findtext("part-list/score-part/part-name"), root.findtext(".//rehearsal")),
                         ("Tune \U0001d11e", "Cello", "B"))

    def test_a_damaged_pdf_goes_to_the_recognizer(self) -> None:
        (self.dir / "part.pdf").write_bytes(b"%PDF-1.7 and nothing more")
        song = self.song(self.dir / "part.pdf")
        recognizer = mock.Mock(return_value=("clarinet3.musicxml", None))
        self.assertEqual(self.process(song, recognizer)["status"], "review")
        recognizer.assert_called_once()
        self.assertIn("error", json.loads((song / "clarinet3-reader.log").read_text(encoding="utf-8")))


if __name__ == "__main__":
    unittest.main()
