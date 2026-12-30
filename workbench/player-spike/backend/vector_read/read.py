"""From the things drawn on the page (prims.py) to the music: bars, notes, lengths, ties, repeats.

Every bar is checked while it is read: do the lengths add up to the time signature, does the bar number printed at the
start of a line agree, is every sign on the staff accounted for. What does not fit is reported, never guessed silently.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from fractions import Fraction as F

from .meaning import begins_in, finish
from .model import (CLEF, FLATS, REACH, SHARPS, STEPS, Bar, Curve, Event, Head, Line, Page, Score, Shape, Sign, Staff, Tempo, Words,
                    find_staffs, ledger_lines, nearest)
from .prims import read_pdf

REST = {"rest.quarter": F(1), "rest.eighth": F(1, 2), "rest.16th": F(1, 4), "rest.32nd": F(1, 8), "rest.64th": F(1, 16), "rest.breve": F(8)}
LONGEST_REST = 500  # bars; no part rests longer, whatever the digits say
LOUDNESS = re.compile(r"p{1,6}|f{1,6}|m[pf]|[sr]?f{1,2}z?p{0,2}|pf|n")


# ---------------------------------------------------------------- staves and bar lines

@dataclass
class BarLine:
    x0: float
    x1: float
    parts: list[tuple[float, bool]]  # x and whether it is thick
    dots_left: int = 0
    dots_right: int = 0

    @property
    def style(self) -> str:
        kinds = "".join("T" if thick else "t" for _, thick in self.parts)
        return {"t": "", "tt": "light-light", "tT": "light-heavy", "Tt": "heavy-light", "T": "heavy", "tTt": "both", "tTTt": "both"}.get(kinds, kinds)


def find_barlines(staff: Staff, heads: list[Sign], dots: list[Sign]) -> list[BarLine]:
    ss, found = staff.ss, []
    for line in staff.page.lines:
        if line.used or abs(line.x0 - line.x1) > 0.1 or not staff.x0 - ss < line.x0 < staff.x1 + ss:
            continue
        if abs(line.y0 - staff.top) < 0.2 * ss and abs(line.y1 - staff.bottom) < 0.2 * ss:
            ends = [h for h in heads if min(abs(line.x0 - h.box[0]), abs(line.x0 - h.box[2])) < 0.25 * ss
                    and staff.top - 0.6 * ss < h.y < staff.bottom + 0.6 * ss]
            if not ends:  # a stem of the same height would have a head on it
                found.append((line.x0, line.width > 0.3 * ss, line))
    for shape in staff.page.shapes:
        x0, y0, x1, y1 = shape.box
        if not shape.used and x1 - x0 < 1.2 * ss and staff.x0 - ss < x0 < staff.x1 + ss \
                and abs(y0 - staff.top) < 0.35 * ss and abs(y1 - staff.bottom) < 0.35 * ss:
            found.append(((x0 + x1) / 2, True, shape))
    found.sort(key=lambda f: f[0])
    bars: list[BarLine] = []
    for x, thick, item in found:
        item.used = "bar line"
        half = (item.box[2] - item.box[0]) / 2 if isinstance(item, Shape) else item.width / 2
        if bars and x - half - bars[-1].x1 < 0.9 * ss:
            bars[-1].parts.append((x, thick))
            bars[-1].x1 = x + half
        else:
            bars.append(BarLine(x - half, x + half, [(x, thick)]))
    for bar in bars:
        near = [d for d in dots if not d.used and 0.3 < abs(d.cy - staff.mid) / ss < 0.7
                and bar.x0 - 1.1 * ss < d.cx < bar.x1 + 1.1 * ss]
        left, right = [d for d in near if d.cx < bar.x0], [d for d in near if d.cx > bar.x1]
        for group, side in ((left, "dots_left"), (right, "dots_right")):
            if len({d.cy > staff.mid for d in group}) == 2:
                setattr(bar, side, len(group))
                for d in group:
                    d.used = "repeat"
    return bars


# ---------------------------------------------------------------- one line of music

class State:
    def __init__(self) -> None:
        self.clef: tuple[str, int] | None = None  # name, and the note on the bottom line
        self.key = 0
        self.time: tuple[int, int, str | None] | None = None
        self.next_key: int | None = None  # announced at the end of the previous line
        self.next_time: tuple[int, int] | None = None
        self.normal = 1.0  # size of an ordinary note head against the staff


class LineReader:
    """Reads one staff into bars. First the notes (build), then what they mean (interpret)."""

    def __init__(self, staff: Staff, state: State):
        self.staff, self.state, self.ss = staff, state, staff.ss
        self.signs: list[Sign] = []
        self.curves: list[Curve] = []
        self.words: list[Words] = []
        self.tempos: list[Tempo] = []
        self.issues: list[str] = []
        self.events: list[Event] = []
        self.rests: list[tuple[float, float]] = []
        self.barlines: list[BarLine] = []

    def of(self, *prefixes: str) -> list[Sign]:
        return [s for s in self.signs if s.name.startswith(prefixes)]

    # -- notes and rests

    def is_small(self, sign: Sign) -> bool:
        return sign.size / (4 * self.ss) < 0.82 * self.state.normal

    def build(self) -> None:
        self.barlines = find_barlines(self.staff, self.of("head."), self.of("dot"))
        self.make_notes(self.of("head."))
        self.make_rests()
        self.events.sort(key=lambda e: e.x)

    def make_notes(self, heads: list[Sign]) -> None:
        staff, ss = self.staff, self.ss
        single: list[Sign] = []
        for h in heads:  # two voices in unison may be printed as two heads on top of each other
            twin = next((o for o in single if o.name == h.name and abs(o.x - h.x) < 0.05 * ss and abs(o.y - h.y) < 0.05 * ss
                         and self.is_small(o) == self.is_small(h)), None)
            if twin:
                h.used = "note"
            else:
                single.append(h)
        heads = single
        stems = [l for l in staff.page.lines if not l.used and abs(l.x0 - l.x1) < 0.1 and l.y1 - l.y0 > 1.2 * ss]
        touching: dict[int, list[tuple[float, int]]] = defaultdict(list)
        for k, stem in enumerate(stems):
            for n, h in enumerate(heads):
                side = min(abs(stem.x0 - h.box[0]), abs(stem.x0 - h.box[2]))
                if side < 0.22 * ss and stem.y0 - 0.6 * ss < h.y < stem.y1 + 0.6 * ss and h.name not in ("head.whole", "head.breve"):
                    touching[k].append((side, n))
        up: dict[int, bool] = {}
        for k, found in touching.items():
            ys = [heads[n].y for _, n in found]
            up[k] = min(ys) - stems[k].y0 > stems[k].y1 - max(ys)
        stem_of: list[dict[bool, int]] = []
        for n, h in enumerate(heads):
            mine = sorted((side, k) for k, found in touching.items() for side, m in found if m == n)
            best: dict[bool, int] = {}
            for side, k in mine:
                best.setdefault(up[k], k)
            if len(best) == 2:  # one head for two voices: a stem up on its right and a stem down on its left
                right, left = stems[best[True]].x0, stems[best[False]].x0
                if not (abs(right - h.box[2]) < 0.22 * ss and abs(left - h.box[0]) < 0.22 * ss):
                    best = {up[mine[0][1]]: mine[0][1]}
            stem_of.append(best)
        for n in [n for n, h in enumerate(heads) if self.is_small(h)]:
            for m, h in enumerate(heads):  # a cue in unison with this part: a small head on a large one, each with its own stem
                here = stem_of[m] | stem_of[n]
                if len(here) == 2 and not self.is_small(h) and abs(h.y - heads[n].y) < 0.2 * ss and abs(h.cx - heads[n].cx) < 0.5 * ss:
                    def miss(head: Sign, way: bool) -> float:
                        return abs(stems[here[way]].x0 - head.box[2 if way else 0])
                    way = min((True, False), key=lambda way: miss(h, way) + miss(heads[n], not way))
                    stem_of[m], stem_of[n] = {way: here[way]}, {not way: here[not way]}
        chosen: dict[int, list[Sign]] = defaultdict(list)
        loose = []
        for h, best in zip(heads, stem_of):
            for k in best.values():
                chosen[k].append(h)
            if not best:
                loose.append(h)
        for k, group in chosen.items():
            stems[k].used = "stem"
            event = self.event(group, stems[k])
            event.up = up[k]
            names = {h.name for h in group}
            event.base = F(2) if "head.half" in names else F(1)
            if len(names) > 1:
                self.issues.append(f"x={event.x:.0f}: different heads on one stem")
            self.events.append(event)
        rows: list[list[Sign]] = []
        for h in sorted(loose, key=lambda h: h.cx):
            if rows and rows[-1][0].name == h.name and (abs(rows[-1][0].cx - h.cx) < 0.4 * ss or (
                    h.box[0] - rows[-1][-1].box[2] < 0.25 * ss and any(round(abs(staff.pos(h.y) - staff.pos(o.y))) == 1 for o in rows[-1]))):
                rows[-1].append(h)  # a chord; two neighbouring notes stand side by side
            else:
                rows.append([h])
        for group in rows:
            event = self.event(group, None)
            event.base = {"head.whole": F(4), "head.breve": F(8)}.get(group[0].name, F(0))
            if not event.base:
                event.base = F(2) if group[0].name == "head.half" else F(1)
                self.issues.append(f"x={event.x:.0f}: {group[0].name} without a stem")
            self.events.append(event)

    def event(self, group: list[Sign], stem: Line | None) -> Event:
        for h in group:
            h.used = "note"
            off = self.staff.pos(h.y)
            if abs(off - round(off)) > 0.25:
                self.issues.append(f"x={h.cx:.0f}: head {abs(off - round(off)):.2f} of a step off the lines")
        event = Event("note", sum(h.cx for h in group) / len(group), min(h.box[0] for h in group), max(h.box[2] for h in group),
                      [Head(h, round(self.staff.pos(h.y)), small=self.is_small(h)) for h in sorted(group, key=lambda h: -h.y)], stem)
        event.small = all(h.small for h in event.heads)
        event.y = sum(h.y for h in group) / len(group)
        event.y0, event.y1 = min(h.box[1] for h in group), max(h.box[3] for h in group)
        return event

    def make_rests(self) -> None:
        staff, ss = self.staff, self.ss
        for s in self.of("rest."):
            s.used = "rest"
            event = Event("rest", s.cx, s.box[0], s.box[2], rest_sign=s, y=s.cy, y0=s.box[1], y1=s.box[3], small=self.is_small(s))
            if s.name == "rest.block":  # a whole rest hangs from a line, a half rest sits on one; outside the staff the lines go on
                hangs, sits = (abs((y - staff.top) / ss - round((y - staff.top) / ss)) < 0.2 for y in (s.box[1], s.box[3]))
                for line in staff.page.lines:  # moved aside for another voice or a cue, it brings a little line of its own
                    if line.used != "staff" and abs(line.y0 - line.y1) < 0.1 and line.x1 - line.x0 < 3 * ss and line.x0 < s.box[0] + 0.3 * ss \
                            and line.x1 > s.box[2] - 0.3 * ss and min(abs(line.y0 - s.box[1]), abs(line.y0 - s.box[3])) < 0.15 * ss:
                        hangs = abs(line.y0 - s.box[1]) < abs(line.y0 - s.box[3])
                        sits, line.used = not hangs, "ledger"
                if hangs == sits:
                    self.issues.append(f"x={s.cx:.0f}: whole or half rest?")
                event.base = F(4) if hangs else F(2)
            else:
                event.base = REST.get(s.name, F(0))
                if not event.base:
                    self.issues.append(f"x={s.cx:.0f}: {s.name} not supported")
            self.events.append(event)

    def beams_and_flags(self) -> None:
        ss, staff, stemmed = self.ss, self.staff, [e for e in self.events if e.stem]
        for shape in staff.page.shapes:
            if shape.used:
                continue
            x0, y0, x1, y1 = shape.box
            cx, cy, thick = (x0 + x1) / 2, (y0 + y1) / 2, shape.span((x0 + x1) / 2)
            if x1 - x0 < 0.5 * ss or not thick or not 0.2 * ss < thick[1] - thick[0] < 0.95 * ss or staff.off(cy) > REACH:
                continue
            if x1 - x0 < 2.2 * ss:  # short strokes across a stem, or by a whole note
                near = [e for e in self.events if e.kind == "note" and (
                        abs(e.stem.x0 - cx) < 0.4 * ss and x0 + 0.2 * ss < e.stem.x0 < x1 - 0.2 * ss  # a half beam stops at its stem
                        if e.stem else e.left - 0.2 * ss < cx < e.right + 0.2 * ss)
                        and min(e.y0, e.stem.y0 if e.stem else e.y0) - 3 * ss < cy < max(e.y1, e.stem.y1 if e.stem else e.y1) + 3 * ss]
                if near:
                    near[0].strokes += 1
                    shape.used = "tremolo"
                    continue
            for event in stemmed:
                x = event.stem.x0
                if x0 - 0.15 * ss <= x <= x1 + 0.15 * ss:
                    upper, lower = shape.span(x)
                    if event.stem.y0 - 0.6 * ss < (upper + lower) / 2 < event.stem.y1 + 0.6 * ss:
                        event.beams.append(shape)
                        shape.used = "beam"
        for flag in self.of("flag."):
            near = [(abs(flag.x - e.stem.x0) + 0.3 * min(abs(flag.y - e.stem.y0), abs(flag.y - e.stem.y1)), k) for k, e in enumerate(stemmed)
                    if abs(flag.x - e.stem.x0) < 0.4 * ss and e.stem.y0 - ss < flag.cy < e.stem.y1 + ss and e.up == flag.name.endswith(".up")]
            if near:
                stemmed[min(near)[1]].flags += int(flag.name.split(".")[1])
                flag.used = "flag"
        for event in stemmed:
            if event.base == 1:
                if event.beams and event.flags:
                    self.issues.append(f"x={event.x:.0f}: beam and flag on one note")
                event.base = F(1, 2 ** max(len(event.beams), event.flags))
            elif event.flags:
                self.issues.append(f"x={event.x:.0f}: flag on a half note")

    def long_rests(self) -> None:
        """The thick bar of a rest that lasts several bars."""
        ss, staff = self.ss, self.staff
        for shape in staff.page.shapes:
            x0, y0, x1, y1 = shape.box
            if shape.used or x1 - x0 < 2.5 * ss or abs((y0 + y1) / 2 - staff.mid) > 0.3 * ss or y1 - y0 > 1.3 * ss \
                    or not staff.x0 < x0 < staff.x1:
                continue
            shape.used = "long rest"
            self.rests.append((x0, x1))
            for line in staff.page.lines:  # its two upright ends
                if not line.used and abs(line.x0 - line.x1) < 0.1 and min(abs(line.x0 - x0), abs(line.x0 - x1)) < 0.4 * ss \
                        and staff.top - 0.2 * ss < line.y0 and line.y1 < staff.bottom + 0.2 * ss:
                    line.used = "long rest"

    # -- bars

    def interpret(self) -> list[Bar]:
        self.beams_and_flags()
        self.long_rests()  # after the beams: a flat beam can lie on the middle line too
        bars = self.cut()
        self.attach_accidentals()
        self.headers(bars)
        self.dots()
        self.tremolos()
        for bar in bars:
            self.numbers(bar)
        self.marks(bars)
        return bars

    def cut(self) -> list[Bar]:
        staff, ss = self.staff, self.ss
        edges, bars = list(self.barlines), []
        start, left = staff.x0, None
        if edges and edges[0].x0 < staff.x0 + 0.8 * ss:
            left = edges.pop(0)
            start = left.x1
        for right in edges + [None]:
            end = right.x0 if right else staff.x1
            events = [e for e in self.events if start < e.x < end]
            rests = [r for r in self.rests if start < (r[0] + r[1]) / 2 < end]
            again = [s for s in self.of("repeat.bar") if start < s.cx < end and staff.off(s.cy) == 0]
            header = [s.box[2] for s in self.of("clef.", "acc.", "time.", "digit.") if start - ss < s.cx < end and staff.off(s.cy) < 2]
            blank = right is not None and end - max(header, default=start) > 6 * ss  # a bar left empty at the start of a line
            if events or rests or again or (right is not None and bars) or blank:
                bar = Bar(staff, start, end, events)
                for e in events:
                    e.bar = bar
                for s in again:
                    s.used, bar.simile = "repeat the bar", True
                if not events and not rests and not again:
                    bar.issues.append("nothing in this bar")
                if left:
                    bar.repeat_start = left.dots_right > 0
                    bar.left = "heavy-light" if bar.repeat_start or left.style == "heavy-light" else ""
                if right:
                    bar.repeat_end = right.dots_left > 0
                    bar.right = "light-heavy" if bar.repeat_end or right.style in ("both", "light-heavy") else right.style
                    if right.style not in ("", "light-light", "light-heavy", "heavy-light", "both", "heavy"):
                        bar.issues.append(f"bar line {right.style}")
                    if right.style == "heavy-light":
                        bar.right = ""  # belongs to the next bar
                else:
                    bar.issues.append("no bar line at the end of the line")
                if rests:
                    bar.rest = rests[0]
                    for shape in staff.page.shapes:
                        x0, y0, x1, y1 = shape.box
                        if shape.used == "long rest" and (x0, x1) == bar.rest and abs((y0 + y1)/2 - staff.mid) < staff.ss:
                            bar.long_rest_sign = Sign("rest.long", x0, y0, staff.ss, shape.box, 1, "outline", 0,
                                                      glyph_path="M0 0L1 0L1 1L0 1Z")
                            break
                    if events:
                        bar.issues.append("notes inside a long rest")
                bars.append(bar)
            if right:
                start, left = right.x1, right
        if bars:
            bars[0].first_on_line = True
            bars[0].x0 = min(bars[0].x0, staff.x0)
        return bars

    def attach_accidentals(self) -> None:
        ss, taken = self.ss, []
        notes = [h for e in self.events for h in e.heads]
        brackets = [s.cx for s in self.signs if s.name == "bracket" or s.code in (0x28, 0x29, 0xE26A, 0xE26B)] + [(w.x0 + w.x1) / 2 for w in self.words if w.text in ("(", ")")]
        for a in sorted(self.of("acc."), key=lambda s: -s.x):
            pos, best = self.staff.pos(a.y), None
            for h in notes:
                gap = h.sign.box[0] - a.box[2]
                between = [t for t in taken if -0.4 * ss < t[0] - a.box[2] < 0.6 * ss and t[1] < h.sign.box[0] + 0.2 * ss] \
                    or [b for b in brackets if a.box[2] - 0.3 * ss < b < h.sign.box[0] + 0.3 * ss]
                # a head pushed to the far side of the stem has the rest of its chord in between
                beside = any(o is not h and abs(o.pos - h.pos) == 1 and 0 < h.sign.cx - o.sign.cx < 1.6 * ss for o in notes)
                if -0.3 * ss < gap < (3 if between else 2.3 if beside else 1.05) * ss and abs(pos - h.pos) < 0.5 and h.acc in (None, a.name) \
                        and (best is None or gap < best[0] - 0.05):
                    best = (gap, h)
            if best:
                for h in notes:  # a head shared by two voices is there twice
                    if h.sign is best[1].sign:
                        h.acc = a.name
                a.used = "accidental"
                taken.append((a.box[0], a.box[2]))

    def headers(self, bars: list[Bar]) -> None:
        """Clef, key and time signature: at the start of a bar, or already in front of the bar line before it."""
        ss, staff, state = self.ss, self.staff, self.state
        kinds = [s for s in self.signs if not s.used and (s.name.startswith(("acc.", "clef.", "time."))
                 or (s.name.startswith("digit.") and abs(abs(s.cy - staff.mid) - ss) < 0.45 * ss)) and staff.off(s.cy) < 3]
        at_start: dict[int, list[Sign]] = defaultdict(list)
        after: list[Sign] = []
        for s in kinds:
            place = next((k for k, b in enumerate(bars) if b.x0 - 0.5 * ss < s.cx < b.x1), None)
            if place is None:
                after.append(s)
                continue
            bar = bars[place]
            first = min([e.left for e in bar.events] + ([bar.rest[0]] if bar.rest else []) + [bar.x1])
            last = max([e.right for e in bar.events] + ([bar.rest[1]] if bar.rest else []) + [bar.x0])
            if s.cx < first:
                at_start[place].append(s)
            elif s.cx > last:
                (at_start[place + 1] if place + 1 < len(bars) else after).append(s)
                if place + 1 < len(bars):
                    bars[place + 1].head = min(bars[place + 1].head or s.box[0], s.box[0])
            elif s.name.startswith("clef.") and CLEF.get(s.name):
                bar.clefs.append((s.x, s.name, CLEF[s.name] - round(staff.pos(s.y))))
                s.used = "clef"
        for k, bar in enumerate(bars):
            self.header(bar, at_start.get(k, []))
            for _, name, bottom in sorted(bar.clefs):
                state.clef = (name, bottom)
        # signs after the last bar line announce the next line; kept, to check that line against
        late = sorted(after, key=lambda s: s.x)
        state.next_key = state.next_time = None
        key = [s for s in late if s.name.startswith("acc.")]
        if key:
            real = [s for s in key if s.name != "acc.natural"]
            state.next_key = -len(real) if real and real[0].name == "acc.flat" else len(real)
        state.next_time = self.time_of(late)[:2] if self.time_of(late) else None
        for s in late:
            s.used = "announces the next line"

    def time_of(self, signs: list[Sign]):
        digits = sorted((s for s in signs if s.name.startswith("digit.")), key=lambda s: s.x)
        upper = "".join(s.name[-1] for s in digits if s.cy < self.staff.mid)
        lower = "".join(s.name[-1] for s in digits if s.cy >= self.staff.mid)
        if upper and lower:
            return int(upper), int(lower), None
        letters = [s for s in signs if s.name.startswith("time.")]
        if letters:
            return (4, 4, "common") if letters[0].name == "time.common" else (2, 2, "cut")
        return None

    def header(self, bar: Bar, signs: list[Sign]) -> None:
        staff, state = self.staff, self.state
        for clef in sorted((s for s in signs if s.name.startswith("clef.")), key=lambda s: s.x):
            clef.used = "clef"
            base = CLEF.get(clef.name)
            if base is None:
                bar.issues.append(f"{clef.name} not supported")
                continue
            bottom = base - round(staff.pos(clef.y))
            if (clef.name, bottom) != state.clef:
                state.clef = (clef.name, bottom)
                bar.clef = state.clef
        key = sorted((s for s in signs if s.name.startswith("acc.")), key=lambda s: s.x)
        if key:
            order = [s for s in key if s.name != "acc.natural"]
            kinds = {s.name for s in order}
            for s in key:
                s.used = "key"
            steps = "".join(STEPS[(state.clef[1] + round(staff.pos(s.y))) % 7] for s in order) if state.clef else ""
            if len(kinds) > 1 or not (SHARPS if kinds == {"acc.sharp"} else FLATS).startswith(steps):
                bar.issues.append(f"key signature reads {steps or '?'}")
            fifths = -len(order) if kinds == {"acc.flat"} else len(order)
            if fifths != state.key:
                state.key = bar.key = fifths
        elif bar.first_on_line and state.key:
            state.key = bar.key = 0
            if state.next_key != 0:
                bar.issues.append("the key signature is gone on this line")
        time = self.time_of(signs)
        for s in signs:
            if s.name.startswith(("digit.", "time.")):
                s.used = "time"
                if not time:
                    bar.issues.append("half a time signature")
        if time and time != state.time:
            state.time = bar.time = time
        if state.time:
            bar.nominal = F(state.time[0] * 4, state.time[1])
        if bar.first_on_line:
            if state.next_key is not None and state.next_key != state.key:
                bar.issues.append(f"the last line announced key {state.next_key}, this one reads {state.key}")
            if state.next_time is not None and state.time and state.next_time != state.time[:2]:
                bar.issues.append(f"the last line announced {state.next_time[0]}/{state.next_time[1]}")

    # -- lengths

    def dots(self) -> None:
        ss = self.ss
        heads = [(e, h.sign) for e in self.events for h in e.heads]
        met: list[Sign] = []
        for d in self.of("dot"):
            if d.used:
                continue
            twin = next((o for o in met if abs(o.cx - d.cx) < 0.05 * ss and abs(o.cy - d.cy) < 0.05 * ss), None)
            if twin:  # two voices on one head print their dots on one spot
                d.used = twin.used
                continue
            met.append(d)
            owner = [(abs(d.cx - h.cx) + 0.02 * abs(d.cy - h.y), k) for k, (e, h) in enumerate(heads)
                     if abs(d.cx - h.cx) < 0.4 * ss and 0.7 * ss < abs(d.cy - h.y) < 9 * ss and not (e.stem and e.stem.y0 < d.cy < e.stem.y1)]
            after = [(d.cx - h.box[2], e) for e, h in heads
                     if 0 < d.cx - h.box[2] < 1.9 * ss and abs(d.cy - h.y) < 0.68 * ss]
            after += [(d.cx - e.right, e) for e in self.events
                      if e.kind == "rest" and -0.1 * ss < d.cx - e.right < 1.6 * ss and e.y0 - 0.5 * ss < d.cy < e.y1 + 0.2 * ss]
            code = {0xE1E7: "after", 0xE4A2: "staccato", 0xE4A3: "staccato"}.get(d.code)
            if after and code != "staccato" and (not owner or code == "after"):
                closest = min(after, key=lambda t: t[0])[0]
                for gap, event in after:  # the voices of a shared head share its dot as well
                    if gap < closest + 0.05 * ss and abs(event.dot_x - d.cx) > 0.25 * ss:
                        event.dots += 1
                        event.dot_x = d.cx
                    elif gap < closest + 1.6 * ss and event.kind == "note" and abs(event.dot_x - d.cx) > 0.25 * ss:
                        event.shared_dots += 1  # two heads side by side with one dot after them
                d.used = "length dot"
            elif owner:
                heads[min(owner)[1]][0].marks.append("staccato")
                d.used = "staccato"

    def reach(self, e: Event) -> tuple[float, float]:
        """The height a note takes up, stem included."""
        if e.stem:
            return min(e.y0, e.stem.y0) - self.ss / 2, max(e.y1, e.stem.y1) + self.ss / 2
        return e.y0 - 4 * self.ss, e.y1 + 4 * self.ss

    def tremolos(self) -> None:
        """Strokes that hang between two notes: the two alternate and share one written length."""
        ss = self.ss
        notes = [e for e in self.events if e.kind == "note"]
        for a, b in zip(notes, notes[1:]):
            if a.bar is not b.bar or a.base < 2 or a.base != b.base:
                continue
            strokes = [s for s in self.staff.page.shapes if not s.used and a.x + 0.3 * ss < (s.box[0] + s.box[2]) / 2 < b.x - 0.3 * ss
                       and s.box[2] - s.box[0] > 0.6 * ss and s.box[0] > a.x - 0.2 * ss and s.box[2] < b.x + 0.9 * ss
                       and min(self.reach(a)[0], self.reach(b)[0]) < (s.box[1] + s.box[3]) / 2 < max(self.reach(a)[1], self.reach(b)[1])]
            shared = [s for s in a.beams if any(s is t for t in b.beams)]
            if strokes or shared:
                a.tremolo, b.tremolo = ("start", len(strokes) + len(shared)), ("stop", len(strokes) + len(shared))
                for s in strokes:
                    s.used = "tremolo"

    def numbers(self, bar: Bar) -> None:
        """Numbers near the staff: how long a long rest is, and tuplets."""
        ss, staff = self.ss, self.staff
        over = sorted((s for s in self.of("digit.") if not s.used and bar.x0 < s.cx < bar.x1 and staff.top - 4 * ss < s.cy < staff.top + 0.5 * ss),
                      key=lambda s: s.x)
        only_rests = bool(bar.rest) or (bool(bar.events) and all(e.kind == "rest" for e in bar.events))
        centre = sum(bar.rest) / 2 if bar.rest else (bar.events[0].x + bar.events[-1].x) / 2 if bar.events else 0
        group = [s for s in over if abs(s.cx - centre) < 3 * ss] if only_rests else []
        if group:
            length = int("".join(s.name[-1] for s in group))
            if length > LONGEST_REST:
                bar.issues.append(f"a rest of {length} bars?")
            if not bar.rest and len(bar.events) == 1:
                bar.long_rest_sign = bar.events[0].rest_sign
            bar.count, bar.events = length if length <= LONGEST_REST else 1, []
            for s in group:
                s.used = "rest length"
        elif bar.rest:  # the number may be printed with an ordinary text font
            plain = [w for w in self.words if not w.used and re.fullmatch(r"\d{1,3}", w.text) and abs((w.x0 + w.x1) / 2 - centre) < 1.5 * ss
                     and staff.top - 5 * ss < (w.y0 + w.y1) / 2 < staff.top + 0.5 * ss]
            if len(plain) == 1:
                bar.count, plain[0].used, bar.events = int(plain[0].text), "rest length", []
            else:
                bar.issues.append("a long rest without its number")
        elif bar.events:
            self.tuplets(bar)

    def tuplets(self, bar: Bar) -> None:
        ss, staff = self.ss, self.staff
        found = [(s.cx, s.cy, int(s.name[-1]), [s]) for s in self.of("tuplet.", "digit.") if not s.used and bar.x0 < s.cx < bar.x1]
        found.sort(key=lambda f: f[0])
        for k in range(len(found) - 1, 0, -1):  # two digits side by side are one number
            a, b = found[k - 1], found[k]
            if abs(a[1] - b[1]) < 0.2 * ss and b[0] - a[0] < 1.1 * ss:
                found[k - 1:k + 1] = [((a[0] + b[0]) / 2, a[1], a[2] * 10 + b[2], a[3] + b[3])]
        for w in self.words:
            if not w.used and re.fullmatch(r"\d{1,2}", w.text) and bar.x0 < (w.x0 + w.x1) / 2 < bar.x1 \
                    and staff.top - 7 * ss < (w.y0 + w.y1) / 2 < staff.bottom + 7 * ss and w.size < 3.2 * ss:
                found.append(((w.x0 + w.x1) / 2, (w.y0 + w.y1) / 2, int(w.text), [w]))
        for x, y, count, items in sorted(found, key=lambda f: f[0]):
            if not 2 <= count <= 15 or x < bar.events[0].left:
                continue
            normal = 2 if count == 3 else 3 if count in (2, 4) else 4 if count < 8 else 8
            sides = [l for l in staff.page.lines if l.used != "staff" and abs(l.y0 - l.y1) < 0.4 * (l.x1 - l.x0) and l.x1 - l.x0 > 0.4 * ss
                     and abs((l.y1 if l.x1 < x else l.y0) - y) < 0.9 * ss and bar.x0 - ss < l.x0 and l.x1 < bar.x1 + ss]  # it may slope
            before, after = [l for l in sides if l.x1 < x + 0.3 * ss], [l for l in sides if l.x0 > x - 0.3 * ss]
            span = None
            if before and after:
                span = max(before, key=lambda l: l.x1).x0, min(after, key=lambda l: l.x0).x1
            best = None
            for voice, rests in ((None, False), (True, False), (False, False), (None, True)):
                if rests and best:
                    break  # a group that begins or ends with a rest only when nothing else fits
                line = [e for e in bar.events if not e.grace and (voice is None or e.up in (voice, None))]
                lines = [line] + [[e for e in line if e.small == small] for small in (False, True)] * any(e.small for e in line)  # a cue keeps to itself
                for run in (line[i:j + 1] for line in lines for i in range(len(line)) for j in range(i, len(line))):
                    unit = sum(e.written for e in run) / count  # the number counts equal units: 3 eighths, 6 sixteenths
                    if unit not in (4, 2, 1, F(1, 2), F(1, 4), F(1, 8), F(1, 16), F(1, 32)) or any(e.tuplet for e in run):
                        continue
                    if len(run) == 1 and not run[0].strokes or len(run) > 1 and unit < min(e.written for e in run):
                        continue
                    if span:
                        far, limit = abs(run[0].left - span[0]) + abs(run[-1].right - span[1]), 2.4 * ss
                    else:
                        if not rests and "rest" in (run[0].kind, run[-1].kind):
                            continue
                        beamed = [e for e in run if e.kind == "note"]
                        if len(run) > 1 and not all({id(b) for b in p.beams} & {id(b) for b in q.beams} for p, q in zip(beamed, beamed[1:])):
                            continue
                        far, limit = abs((run[0].x + run[-1].x) / 2 - x), 1.0 * ss
                    if far < limit and (best is None or far < best[0] - 0.01):
                        best = (far, run)
            if best:
                bar.tuplets.append((count, best[1]))
                for e in best[1]:
                    e.tuplet = (count, normal)
                best[1][0].tuplet_edge.append("start")
                best[1][-1].tuplet_edge.append("stop")
                for item in items:
                    item.used = "tuplet"
                for line in before + after if span else []:
                    line.used = line.used or "tuplet bracket"
            elif isinstance(items[0], Sign) or min((e.far(x, y, ss) for e in bar.events if e.kind == "note"), default=99) < 4.5:
                bar.issues.append(f"the number {count} at x={x:.0f} fits no notes")

    # -- marks that do not change the length

    def marks(self, bars: list[Bar]) -> None:
        ss = self.ss
        for line in self.staff.page.lines:  # a tenuto may be a stroke right above or below its note, shorter than any ledger line
            x, length = (line.x0 + line.x1) / 2, line.x1 - line.x0
            if not line.used and abs(line.y0 - line.y1) < 0.1 and 0.75 * ss < length < 1.5 * ss:
                under = [(e.far(x, line.y0, ss), k) for k, e in enumerate(self.events) if e.kind == "note" and abs(e.x - x) < 0.25 * ss]
                if under and 0.6 < min(under)[0] < 3:
                    self.events[min(under)[1]].marks.append("art.tenuto")
                    line.used = "mark"
        for s in self.of("art.", "fermata", "trill", "turn", "mordent", "caesura", "breath"):
            near = [(e.far(s.cx, s.cy, ss), k) for k, e in enumerate(self.events) if abs(e.x - s.cx) < 1.0 * ss or abs(e.x - s.x) < 1.0 * ss]
            if near and s.font == "outline" and s.name.startswith("art.") and min(near)[0] > 7:  # some letter that looks like it
                s.used = "not a mark"
                continue
            if near:
                self.events[min(near)[1]].marks.append(s.name.replace(".below", ""))
                s.used = "mark"
            elif s.name.startswith("fermata") or s.name in ("caesura", "breath"):
                s.used = "mark"
                ahead = [e for e in self.events if e.x < s.cx and s.cx - e.x < 12 * ss and not e.grace]
                if ahead and not s.name.startswith("fermata"):  # they stand behind the note they follow
                    max(ahead, key=lambda e: e.x).marks.append(s.name)
        groups: list[list[Sign]] = []
        for s in sorted(self.of("dyn."), key=lambda s: s.box[0]):  # m and f side by side are one mark; some are printed twice
            s.used = "dynamic"
            if any(o.name == s.name and abs(o.box[0] - s.box[0]) < 0.4 * ss and abs(o.y - s.y) < 0.4 * ss for g in groups[-4:] for o in g):
                continue
            home = next((g for g in reversed(groups[-4:]) if abs(g[-1].y - s.y) < 0.3 * ss
                         and 0.3 * (g[-1].box[2] - g[-1].box[0]) < s.box[0] - g[-1].box[0] < g[-1].box[2] - g[-1].box[0] + 0.5 * ss), None)
            if home:
                home.append(s)
            else:
                groups.append([s])
        for group in groups:
            if not LOUDNESS.fullmatch("".join(s.name[4:] for s in group)):  # two marks close together, or no marks at all
                groups += [[s] for s in group if len(group) > 1]
                continue
            middle = (group[0].box[0] + group[-1].box[2]) / 2
            # close to a bar line it belongs to the bar it stands in
            bar = min((b for b in bars if b.x0 - ss < middle < b.x1 + ss), key=lambda b: max(b.x0 - middle, middle - b.x1, 0), default=None)
            if bar:
                bar.dynamics.append((middle, "".join(s.name[4:] for s in group)))
        for t in self.tempos if bars else ():
            begins_in(bars, t.x, ss).tempos.append(t)


# ---------------------------------------------------------------- the whole part

def home_of_head(staffs: list[Staff], s: Sign, ledgers: list[Line]) -> int | None:
    """Which staff a head belongs to. Far from the staff, its ledger lines decide."""
    first = nearest(staffs, s.cx, s.cy)
    if first is None or staffs[first].off(s.y) < 0.8:
        return first
    ranked = []
    for i, staff in enumerate(staffs):
        if staff.off(s.y) < REACH and staff.x0 - staff.ss < s.cx < staff.x1 + staff.ss:
            found, need = ledger_lines(staff, s, ledgers)
            ranked.append((len(found) < need, staff.off(s.y), i))
    return min(ranked)[2] if ranked else first


def share_out(page: Page, readers: list[LineReader]) -> None:
    """Give every sign, word and curve of a page to the line of music it belongs to."""
    staffs = [r.staff for r in readers]
    ledgers = [l for l in page.lines if not l.used and abs(l.y0 - l.y1) < 0.15 and l.x1 - l.x0 < 8 * staffs[0].ss]
    later = []
    for s in page.signs:
        if s.name.startswith("head."):
            home = home_of_head(staffs, s, ledgers)
            if home is not None:
                for line in ledger_lines(staffs[home], s, ledgers)[0]:
                    line.used = "ledger"
        elif s.name.startswith("rest.") or any(st.off(s.cy) == 0 and st.x0 - st.ss < s.cx < st.x1 + st.ss for st in staffs):
            home = nearest(staffs, s.cx, s.cy)
        else:
            later.append(s)
            continue
        if home is not None:
            readers[home].signs.append(s)
    for reader in readers:
        reader.build()

    def closest(x: float, y: float, reach: float) -> int | None:
        ranked = [(e.far(x, y, r.ss), i) for i, r in enumerate(readers) for e in r.events if abs(e.x - x) < 5 * r.ss]
        return min(ranked)[1] if ranked and min(ranked)[0] < reach else None

    for s in later:
        home = None
        if s.name.startswith("dyn."):  # in a part they stand under the notes
            above = [(s.cy - st.bottom, i) for i, st in enumerate(staffs) if st.bottom < s.cy < st.bottom + 9 * st.ss and st.x0 - 4 * st.ss < s.cx < st.x1 + st.ss]
            home = min(above)[1] if above else None
        elif s.name in ("segno", "coda"):
            below = [(st.top - s.cy, i) for i, st in enumerate(staffs) if s.cy < st.top < s.cy + REACH * st.ss]
            home = min(below)[1] if below else None
        elif s.name.startswith("acc."):  # left of a head at the same height; else it is part of a key signature
            right = [(h.sign.box[0] - s.box[2], i) for i, r in enumerate(readers) for e in r.events for h in e.heads
                     if abs(h.sign.y - s.y) < 0.3 * r.ss and -0.3 * r.ss < h.sign.box[0] - s.box[2] < 3 * r.ss]
            home = min(right)[1] if right else None
        elif s.name.startswith(("dot", "flag.", "art.", "fermata", "trill", "turn", "mordent", "tuplet.")):
            home = closest(s.cx, s.cy, 9)
        if home is None:
            home = nearest(staffs, s.cx, s.cy)
        if home is not None:
            readers[home].signs.append(s)
    for w in page.words:
        home = nearest(staffs, (w.x0 + w.x1) / 2, (w.y0 + w.y1) / 2)
        if home is not None:
            readers[home].words.append(w)
    for t in page.tempos:  # a tempo stands above the line it is for
        below = [(st.top - t.y + max(st.x0 - t.x, t.x - st.x1, 0), i) for i, st in enumerate(staffs) if st.top > t.y - st.ss]
        if below:
            readers[min(below)[1]].tempos.append(t)
    for c in page.curves:
        cost = []
        if c.right[0] < min(s.x0 - 4 * s.ss for s in staffs) or c.left[0] > max(s.x1 + 2 * s.ss for s in staffs):
            continue  # crop marks and the like
        for i, r in enumerate(readers):
            notes = [e for e in r.events if e.kind == "note"]
            if not notes or r.staff.off((c.left[1] + c.right[1]) / 2) > REACH:
                continue
            tips = [min((e.far(*tip, r.ss) for e in notes if abs(e.x - tip[0]) < 3 * r.ss), default=6.0) for tip in (c.left, c.right)]
            # the half of a broken curve has only one end at a note
            broken = c.left[0] < notes[0].left - 0.2 * r.ss or c.right[0] > r.staff.x1 - 1.5 * r.ss
            cost.append((min(tips) * 2 if broken else sum(tips), i))
        home = min(cost)[1] if cost else nearest(staffs, (c.left[0] + c.right[0]) / 2, (c.left[1] + c.right[1]) / 2)
        if home is not None:
            readers[home].curves.append(c)


def joined(page: Page) -> set[int]:
    """The staves of a page that an upright line ties to the next one: a score, or a part on two staves."""
    upright = [(l.x0, l.y0, l.y1) for l in page.lines if abs(l.x0 - l.x1) < 0.1] + [(s.box[0], s.box[1], s.box[3]) for s in page.shapes if s.box[2] - s.box[0] < 3]
    out = set()
    for k, (a, b) in enumerate(zip(page.staffs, page.staffs[1:])):
        if any(y0 < a.bottom - a.ss and y1 > b.top + b.ss and min(a.x0, b.x0) - 3 * a.ss < x < max(a.x1, b.x1) + a.ss for x, y0, y1 in upright):
            out |= {k, k + 1}
    return out


def read(path) -> Score:
    pages, namer = read_pdf(path)
    state, bars, staffs, issues, several = State(), [], [], [], 0
    sizes: Counter = Counter()
    for page in pages:
        page.staffs = find_staffs(page)
        if not page.staffs:
            issues.append(f"page {page.number}: no staff lines" + (", it is a picture" if page.picture else ""))
        for s in page.signs:
            home = nearest(page.staffs, s.cx, s.cy) if s.name.startswith("head.") else None
            if home is not None:
                sizes[round(s.size / (4 * page.staffs[home].ss), 2)] += 1
    # cue notes can outnumber the others: the ordinary size is the largest one that is common
    state.normal = max((k for k, n in sizes.items() if n >= 0.1 * sum(sizes.values())), default=1.0)
    lines = []
    for page in pages:
        readers = [LineReader(staff, state) for staff in page.staffs]
        if readers:
            share_out(page, readers)
        together = joined(page)
        several += len(together)
        if together:
            issues.append(f"page {page.number}: {len(together)} of {len(page.staffs)} staves are joined, this is not a one-line part")
        for reader in readers:
            reader.staff.number = len(staffs) + 1
            staffs.append(reader.staff)
            made = reader.interpret()
            if readers.index(reader) in together:
                for bar in made:
                    bar.issues.append("one of several staves that sound together")
            lines.append((reader, made))
            bars += made
            issues += [f"line {reader.staff.number}: {i}" for i in reader.issues]
    score = Score(bars, staffs, pages, issues, namer.notes, joined=several)
    finish(score, lines)
    return score
