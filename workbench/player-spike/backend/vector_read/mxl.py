"""Write what was read as the MusicXML CueScore plays."""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from fractions import Fraction as F
from math import lcm
from pathlib import Path

from .model import CLEF, STEPS, Bar, Event, Score, Tempo, Words

TYPES = {F(8): "breve", F(4): "whole", F(2): "half", F(1): "quarter", F(1, 2): "eighth", F(1, 4): "16th", F(1, 8): "32nd",
         F(1, 16): "64th"}
ACC = {"acc.sharp": "sharp", "acc.flat": "flat", "acc.natural": "natural", "acc.dsharp": "double-sharp", "acc.dflat": "flat-flat"}
ARTICULATION = {"art.accent": ["accent"], "art.marcato": ["strong-accent"], "staccato": ["staccato"], "art.tenuto": ["tenuto"],
                "art.portato": ["tenuto", "staccato"], "art.wedge": ["staccatissimo"], "caesura": ["caesura"], "breath": ["breath-mark"]}
ORNAMENT = {"trill": "trill-mark", "mordent": "inverted-mordent", "mordent.lower": "mordent", "turn": "turn"}  # MusicXML's mordent is the one with a stroke
DYNAMICS = {"p", "pp", "ppp", "pppp", "ppppp", "pppppp", "f", "ff", "fff", "ffff", "fffff", "ffffff", "mp", "mf", "sf", "sfp", "sfpp", "fp", "rf", "rfz", "sfz",
            "sffz", "fz", "n", "pf", "sfzp"}  # all that MusicXML has an element for
OCTAVE = {"clef.G8vb": "-1", "clef.G8va": "1"}


NOT_XML = re.compile("[^\t\n\r\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")  # some PDFs give their letters control codes


def sub(parent, tag, text=None, **attributes):
    element = ET.SubElement(parent, tag, {k.replace("_", "-"): str(v) for k, v in attributes.items()})
    if text is not None:
        element.text = NOT_XML.sub("", str(text))
    return element


class Writer:
    def __init__(self, score: Score):
        self.score = score
        lengths = [e.length for b in score.bars for e in b.events] + [b.nominal for b in score.bars]
        self.divisions = lcm(*(v.denominator for v in lengths)) if lengths else 1
        self.active: dict[int, int] = {}

    def dur(self, value: F) -> str:
        return str(int(value * self.divisions))

    def note(self, measure, e: Event, nominal: F) -> None:
        for k, head in enumerate(e.heads or [None]):
            note = sub(measure, "note")
            if e.grace:
                sub(note, "grace")
            if e.cue or (head and head.small and not e.small):  # a small head in an ordinary chord is only a suggestion
                sub(note, "cue")
            if k:
                sub(note, "chord")
            if head is None:
                sub(note, "rest", **({"measure": "yes"} if e.whole_bar else {}))
            else:
                pitch = sub(note, "pitch")
                sub(pitch, "step", STEPS[head.diatonic % 7])
                if head.alter:
                    sub(pitch, "alter", head.alter)
                sub(pitch, "octave", head.diatonic // 7)
            if not e.grace:
                sub(note, "duration", self.dur(nominal if e.whole_bar else e.length))
            if head and head.tie_stop:
                sub(note, "tie", type="stop")
            if head and head.tie_start:
                sub(note, "tie", type="start")
            sub(note, "voice", e.voice)
            if not e.whole_bar:
                sub(note, "type", TYPES[e.base])
                for _ in range(e.dots):
                    sub(note, "dot")
            if head and head.acc:
                sub(note, "accidental", ACC[head.acc])
            ratio = e.tuplet or ((2, 1) if e.tremolo else None)
            if ratio:
                change = sub(note, "time-modification")
                sub(change, "actual-notes", ratio[0])
                sub(change, "normal-notes", ratio[1])
            sub(note, "staff", 1)
            if e.kind == "note":
                self.notations(note, e, head, k == 0)
            elif "fermata" in e.marks:
                sub(sub(note, "notations"), "fermata", type="upright")

    def notations(self, note, e: Event, head, first: bool) -> None:
        out = ET.Element("notations")
        if head.tie_stop:
            sub(out, "tied", type="stop")
        if head.tie_start:
            sub(out, "tied", type="start")
        if first:
            for kind, number in sorted(e.slurs, key=lambda s: s[0] == "start"):
                if kind == "stop":
                    sub(out, "slur", type="stop", number=self.active.pop(number, 1))
                else:
                    self.active[number] = next(n for n in range(1, 17) if n not in self.active.values())
                    sub(out, "slur", type="start", number=self.active[number], **({"line_type": "dashed"} if number in self.score.dashed_slurs else {}))
            for edge in e.tuplet_edge:
                sub(out, "tuplet", type=edge, bracket="no")
            ornaments, articulations = ET.Element("ornaments"), ET.Element("articulations")
            if e.tremolo:
                sub(ornaments, "tremolo", e.tremolo[1], type=e.tremolo[0])
            elif e.strokes:
                sub(ornaments, "tremolo", min(e.strokes, 4), type="single")
            for mark in dict.fromkeys(e.marks):
                if mark in ORNAMENT:
                    sub(ornaments, ORNAMENT[mark])
                for tag in ARTICULATION.get(mark, []):
                    sub(articulations, tag)
            for group in (ornaments, articulations):
                if len(group):
                    out.append(group)
            if "fermata" in e.marks:
                sub(out, "fermata", type="upright")
        if len(out):
            note.append(out)

    def direction(self, measure, child, placement="below", sound=None, words="") -> None:
        direction = sub(measure, "direction", placement=placement)
        if words:
            sub(sub(direction, "direction-type"), "words", words)
        sub(direction, "direction-type").append(child)
        if sound:
            sub(direction, "sound", **sound)

    @staticmethod
    def nearest(bar: Bar, x: float, place) -> F:
        """The onset of the note closest to a mark."""
        return min(((abs(place(e) - x), e.onset) for e in bar.events if not e.grace), default=(0, F(0)))[1]

    @staticmethod
    def wedge_place(bar: Bar, x: float, kind: str) -> F:
        """A hairpin opens with the note it begins at and is over before the first note behind it."""
        if kind == "stop":
            return min((e.onset for e in bar.events if not e.grace and e.left > x - 0.5 * bar.staff.ss), default=F(10**6))
        return Writer.nearest(bar, x, lambda e: e.left)

    def tempo(self, measure, tempo: Tempo) -> None:
        mark = ET.Element("metronome", {"parentheses": "no"})
        sub(mark, "beat-unit", tempo.unit)
        for _ in range(tempo.dots):
            sub(mark, "beat-unit-dot")
        sub(mark, "per-minute", f"{tempo.count:g}")
        words = " ".join(w.text for w in tempo.words if w.used == "words")  # a bar number may stand in the same line
        self.direction(measure, mark, "above", {"tempo": f"{tempo.bpm:g}"}, words)

    def clef(self, attributes, name: str, bottom: int) -> None:
        clef = sub(attributes, "clef")
        sub(clef, "sign", name[5])
        sub(clef, "line", (CLEF[name] - bottom) // 2 + 1)
        if name in OCTAVE:
            sub(clef, "clef-octave-change", OCTAVE[name])

    def bar(self, bar: Bar, part, first: bool, new_page: bool) -> None:
        measure = sub(part, "measure", number=bar.number)
        if bar.implicit:
            measure.set("implicit", "yes")
        measure.set("width", f"{(bar.x1 - bar.x0) / bar.staff.ss * 10:.1f}")
        if bar.first_on_line and not first:
            sub(measure, "print", new_system="yes", **({"new_page": "yes"} if new_page else {}))
        attributes = ET.Element("attributes")
        if first:
            sub(attributes, "divisions", self.divisions)
        if bar.key is not None or first:
            sub(sub(attributes, "key"), "fifths", bar.key or 0)
        if bar.time:
            time = sub(attributes, "time", **({"symbol": bar.time[2]} if bar.time[2] else {}))
            sub(time, "beats", bar.time[0])
            sub(time, "beat-type", bar.time[1])
        if bar.clef:
            self.clef(attributes, *bar.clef)
        if bar.count > 1:
            sub(sub(attributes, "measure-style"), "multiple-rest", bar.count)
        if len(attributes):
            measure.append(attributes)
        starts, stops = [n for k, n in bar.endings if k == "start"], [n for k, n in bar.endings if k == "stop"]
        if bar.repeat_start or bar.left or starts:
            left = sub(measure, "barline", location="left")
            if bar.repeat_start or bar.left:
                sub(left, "bar-style", "heavy-light")
            for n in starts:
                sub(left, "ending", number=n, type="start")
            if bar.repeat_start:
                sub(left, "repeat", direction="forward")
        if "top" in bar.jumps:  # the player knows no da capo: it goes back to a sign on the first bar
            sub(measure, "sound", segno="s1")
        if "segno" in bar.jumps:
            self.direction(measure, ET.Element("segno"), "above", {"segno": "s1"})
        if "coda" in bar.jumps:
            self.direction(measure, ET.Element("coda"), "above", {"coda": "c1"})
        # both belong to the nearest note: a dynamic stands under its middle, a tempo begins at its left edge
        waiting = [(self.nearest(bar, x, lambda e: e.x), k, mark) for k, (x, mark) in enumerate(sorted(bar.dynamics))]
        waiting += [(self.nearest(bar, t.x, lambda e: e.left), k - 99, t) for k, t in enumerate(sorted((t for t in bar.tempos if t.count), key=lambda t: t.x))]
        waiting += [(self.nearest(bar, x, lambda e: e.left), k - 50, w) for k, (x, w) in enumerate(sorted(bar.words, key=lambda w: w[0]))]
        waiting += [(self.wedge_place(bar, x, kind), k + 99, (kind, n)) for k, (x, kind, n) in enumerate(sorted(bar.wedges))]
        waiting.sort(key=lambda w: w[:2])
        for letters in bar.rehearsals:
            mark = ET.Element("rehearsal")
            mark.text = NOT_XML.sub("", letters)
            self.direction(measure, mark, "above")

        def say(upto: F | None) -> None:
            while waiting and (upto is None or waiting[0][0] <= upto):
                mark = waiting.pop(0)[2]
                if isinstance(mark, Tempo):
                    self.tempo(measure, mark)
                elif isinstance(mark, Words):
                    words = ET.Element("words")
                    words.text = mark.text
                    self.direction(measure, words, "above" if mark.y0 + mark.y1 < 2 * bar.staff.mid else "below")
                elif isinstance(mark, tuple):
                    self.direction(measure, ET.Element("wedge", {"type": mark[0], "number": str(mark[1] % 6 + 1)}))
                else:
                    dynamics = ET.Element("dynamics")
                    sub(dynamics, *((mark,) if mark in DYNAMICS else ("other-dynamics", mark)))
                    self.direction(measure, dynamics)

        if not bar.events:
            say(None)
            rest = sub(measure, "note")
            sub(rest, "rest", measure="yes")
            sub(rest, "duration", self.dur(bar.nominal))
            sub(rest, "voice", 1)
            sub(rest, "staff", 1)
        clefs = sorted(bar.clefs)
        cursor = F(0)
        for voice in sorted({e.voice for e in bar.events}):
            if cursor:
                sub(sub(measure, "backup"), "duration", self.dur(cursor))
                cursor = F(0)
            for e in sorted((e for e in bar.events if e.voice == voice and e.base), key=lambda e: (e.onset, not e.grace, e.x)):
                if e.onset > cursor and not e.grace:
                    gap = sub(measure, "forward")
                    sub(gap, "duration", self.dur(e.onset - cursor))
                    sub(gap, "voice", voice)
                    cursor = e.onset
                while clefs and clefs[0][0] < e.x:
                    self.clef(sub(measure, "attributes"), *clefs.pop(0)[1:])
                say(e.onset)
                self.note(measure, e, bar.nominal)
                if not e.grace:
                    cursor += bar.nominal if e.whole_bar else e.length
        say(None)
        for _, name, bottom in clefs:
            self.clef(sub(measure, "attributes"), name, bottom)
        measures = [measure]
        for extra in range(1, bar.count):  # the hidden bars of a long rest carry no width
            hidden = sub(part, "measure", number=bar.number + extra)
            hidden.append(ET.fromstring(ET.tostring(measure.find("note"))))
            measures.append(hidden)
        last = measures[-1]
        for jump, words, sound in (("tocoda", "To Coda", {"tocoda": "c1"}), ("dalsegno", "D.S.", {"dalsegno": "s1"}), ("dacapo", "D.C.", {"dalsegno": "s1"})):
            if jump in bar.jumps:
                mark = ET.Element("words")
                mark.text = words
                self.direction(last, mark, "above", sound)
        if bar.right or bar.repeat_end or stops:
            right = sub(last, "barline", location="right")
            if bar.right:
                sub(right, "bar-style", bar.right)
            for n in stops:
                sub(right, "ending", number=n, type="stop")
            if bar.repeat_end:
                sub(right, "repeat", direction="backward")

    def write(self, path: Path, title: str, part_name: str = "Clarinet 3") -> None:
        root = ET.Element("score-partwise", {"version": "4.0"})
        sub(sub(root, "work"), "work-title", title)
        item = sub(sub(root, "part-list"), "score-part", id="P1")
        sub(item, "part-name", part_name)
        part = sub(root, "part", id="P1")
        page = None
        for k, bar in enumerate(self.score.bars):
            self.bar(bar, part, k == 0, page is not None and bar.staff.page is not page)
            page = bar.staff.page
        ET.indent(root)
        path.write_bytes(b"<?xml version='1.0' encoding='utf-8'?>\n" + ET.tostring(root, encoding="utf-8") + b"\n")
