"""What the steps hand to each other: things drawn on a page, and the music they turn into.

Coordinates are page points, y grows downwards. Lengths and onsets are exact fractions of a quarter note.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from fractions import Fraction as F
from math import hypot

SHARPS, FLATS = "FCGDAEB", "BEADGCF"
STEPS = "CDEFGAB"
ALTER = {"acc.sharp": 1, "acc.flat": -1, "acc.natural": 0, "acc.dsharp": 2, "acc.dflat": -2}
CLEF = {"clef.G": 32, "clef.F": 24, "clef.C": 28, "clef.G8vb": 25, "clef.G8va": 39}  # the note on the clef's own line
REACH = 13  # staff spaces: what is further away than this from every staff is a title or a footer


# ---------------------------------------------------------------- drawn on the page

@dataclass
class Sign:
    name: str
    x: float
    y: float  # the font's own reference point: the middle of a note head, the line of a clef
    size: float
    box: tuple[float, float, float, float]
    score: float
    font: str
    code: int
    used: str = ""
    glyph_path: str = ""  # SVG in a unit square, y down, even-odd fill

    @property
    def cx(self) -> float:
        return (self.box[0] + self.box[2]) / 2

    @property
    def cy(self) -> float:
        return (self.box[1] + self.box[3]) / 2


@dataclass
class Words:
    text: str
    x0: float
    y0: float
    x1: float
    y1: float
    size: float
    font: str
    used: str = ""
    open: bool = False  # a space follows: the next piece of text is a new word
    coded: bool = True  # the file says which letters these are; without that they are only what the glyph numbers look like


@dataclass
class Line:
    x0: float
    y0: float
    x1: float
    y1: float
    width: float
    used: str = ""


@dataclass
class Shape:
    """A filled polygon: a beam, the bar of a long rest, a thick bar line."""
    points: list[tuple[float, float]]
    used: str = ""

    @property
    def box(self):
        xs, ys = [p[0] for p in self.points], [p[1] for p in self.points]
        return min(xs), min(ys), max(xs), max(ys)

    def span(self, x: float) -> tuple[float, float] | None:
        """Upper and lower edge at one x."""
        x0, _, x1, _ = self.box
        x = min(max(x, x0), x1)
        cuts = []
        for (ax, ay), (bx, by) in zip(self.points, self.points[1:] + self.points[:1]):
            if min(ax, bx) - 1e-6 <= x <= max(ax, bx) + 1e-6:
                cuts += [ay, by] if abs(ax - bx) < 1e-6 else [ay + (by - ay) * (x - ax) / (bx - ax)]
        return (min(cuts), max(cuts)) if cuts else None


@dataclass
class Curve:
    left: tuple[float, float]
    right: tuple[float, float]
    bulge: float  # how far the middle lies above (+) or below (-) its ends
    dashed: bool = False  # the editor's suggestion; a slur all the same
    used: str = ""
    ss: float = 0.0
    starts: "Event | None" = None
    ends: "Event | None" = None
    coming: bool = False  # from the line before
    leaving: bool = False  # to the next line
    pair: "tuple | None" = None
    pairs: list = field(default_factory=list)


@dataclass
class Tempo:
    """A metronome mark: so many of these notes a minute."""
    x: float  # where its line of text begins
    y: float
    unit: str  # quarter, half ...
    dots: int
    count: float | None  # None: it is printed, but the number cannot be read
    words: list[Words] = field(default_factory=list)  # Allegro, a tempo: the text in front of the note

    @property
    def bpm(self) -> float | None:
        """In quarter notes, as the player counts."""
        size = {"whole": 4, "half": 2, "quarter": 1, "eighth": 0.5, "16th": 0.25}[self.unit]
        return None if self.count is None else self.count * size * (2 - 0.5 ** self.dots)


@dataclass
class Page:
    number: int
    width: float
    height: float
    signs: list[Sign] = field(default_factory=list)
    words: list[Words] = field(default_factory=list)
    lines: list[Line] = field(default_factory=list)
    shapes: list[Shape] = field(default_factory=list)
    curves: list[Curve] = field(default_factory=list)
    boxes: list[tuple[float, float, float, float]] = field(default_factory=list)
    odd: list[tuple] = field(default_factory=list)  # drawings that fit none of these
    staffs: list["Staff"] = field(default_factory=list)
    tempos: list[Tempo] = field(default_factory=list)
    picture: bool = False  # a large part of it is a photograph or a scan


# ---------------------------------------------------------------- music

@dataclass
class Staff:
    page: Page
    lines: list[float]
    x0: float
    x1: float
    number: int = 0

    top = property(lambda s: s.lines[0])
    bottom = property(lambda s: s.lines[4])
    mid = property(lambda s: s.lines[2])
    ss = property(lambda s: (s.lines[4] - s.lines[0]) / 4)

    def pos(self, y: float) -> float:
        return (self.bottom - y) / (self.ss / 2)

    def off(self, y: float) -> float:
        """Distance from the staff, in staff spaces; 0 inside it."""
        return max(self.top - y, y - self.bottom, 0) / self.ss


@dataclass
class Head:
    sign: Sign
    pos: int
    acc: str | None = None
    diatonic: int = 0
    alter: int = 0
    tie_start: bool = False
    tie_stop: bool = False
    small: bool = False
    tied_from: "tuple | None" = None  # the event and head this one is tied to


@dataclass(eq=False)
class Event:
    kind: str  # note or rest
    x: float  # middle of the head or rest
    left: float
    right: float
    heads: list[Head] = field(default_factory=list)
    stem: Line | None = None
    up: bool | None = None
    base: F = F(0)
    dots: int = 0
    dot_x: float = 0.0
    shared_dots: int = 0  # dots printed once for two voices on the same line; used when the bar needs them
    beams: list[Shape] = field(default_factory=list)
    flags: int = 0
    strokes: int = 0  # a note repeated quickly (tremolo on one stem): the length stays
    tuplet: tuple[int, int] | None = None
    tuplet_edge: list[str] = field(default_factory=list)
    tremolo: tuple[str, int] | None = None  # two notes in alternation: they share one written length
    small: bool = False
    grace: bool = False
    cue: bool = False
    whole_bar: bool = False
    voice: int = 1
    marks: list[str] = field(default_factory=list)
    slurs: list[tuple[str, int]] = field(default_factory=list)
    onset: F = F(0)
    y: float = 0.0
    y0: float = 0.0
    y1: float = 0.0
    bar: "Bar | None" = None
    rest_sign: Sign | None = None

    @property
    def written(self) -> F:
        return self.base * (2 - F(1, 2 ** self.dots))

    @property
    def length(self) -> F:
        value = self.written
        if self.tuplet:
            value = value * self.tuplet[1] / self.tuplet[0]
        return value / 2 if self.tremolo else value

    @property
    def begin(self) -> F:
        return self.bar.begin + self.onset

    @property
    def end(self) -> F:
        return self.begin + (self.bar.nominal if self.whole_bar else self.length)

    def far(self, x: float, y: float, ss: float) -> float:
        """Distance of a point from this note, heads and stem end, in staff spaces."""
        points = [(h.sign.cx, h.sign.y) for h in self.heads] or [(self.x, self.y)]
        if self.stem:
            points.append((self.stem.x0, self.stem.y0 if self.up else self.stem.y1))
        return min(hypot(x - px, y - py) for px, py in points) / ss


@dataclass(eq=False)
class Bar:
    staff: Staff
    x0: float
    x1: float
    events: list[Event] = field(default_factory=list)
    count: int = 1  # how many bars it stands for
    number: int = 0
    begin: F = F(0)
    implicit: bool = False
    nominal: F = F(4)
    clef: tuple[str, int] | None = None  # name, and the note on the bottom line
    clefs: list[tuple[float, str, int]] = field(default_factory=list)  # changes inside the bar
    key: int | None = None
    time: tuple[int, int, str | None] | None = None
    left: str = ""
    right: str = ""
    repeat_start: bool = False
    repeat_end: bool = False
    endings: list[tuple[str, str]] = field(default_factory=list)
    jumps: list[str] = field(default_factory=list)
    dynamics: list[tuple[float, str]] = field(default_factory=list)
    tempos: list[Tempo] = field(default_factory=list)
    rehearsals: list[str] = field(default_factory=list)
    words: list[tuple[float, Words]] = field(default_factory=list)  # where it begins, and the text: rit., cresc., Solo
    wedges: list[tuple[float, str, int]] = field(default_factory=list)  # x, crescendo / diminuendo / stop, and which one
    issues: list[str] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)  # worth telling, but nothing is wrong
    first_on_line: bool = False
    head: float | None = None  # where its new key or time signature begins, when that stands in front of the bar line
    long_rest_sign: Sign | None = None
    rest: tuple[float, float] | None = None  # the thick bar of a long rest
    simile: bool = False  # the sign that says: play the bar before once more
    tuplets: list[tuple[int, list]] = field(default_factory=list)

    @property
    def sounding(self) -> F:
        return max((e.onset + (self.nominal if e.whole_bar else e.length) for e in self.events if not e.grace), default=self.nominal)


@dataclass
class Score:
    bars: list[Bar]
    staffs: list[Staff]
    pages: list[Page]
    issues: list[str]
    names: Counter
    printed: list[tuple[str, int, int]] = field(default_factory=list)  # a bar number on the page, against ours
    lost_slurs: list[int] = field(default_factory=list)
    slur_ends: dict[int, tuple[Event, Event]] = field(default_factory=dict)
    dashed_slurs: set[int] = field(default_factory=set)
    jumps: list[str] = field(default_factory=list)
    joined: int = 0  # staves that sound together with another one

    @property
    def doubtful(self) -> list[Bar]:
        """The bars where something on the page does not fit what was read."""
        return [b for b in self.bars if b.issues]

    @property
    def kind(self) -> str:
        """vector: can be trusted outside the doubtful bars. scan: pictures, nothing drawn to read. score: more than one part.
        unclear: drawn, but too much of it is not understood (parts that can be read have at most 7% doubtful bars, the others over 14%)."""
        if not self.bars:  # without pictures it may be percussion on a single line
            return "scan" if any(p.picture for p in self.pages) else "unclear"
        if 2 * self.joined > len(self.staffs):
            return "score"
        unread = any(not p.staffs and (p.picture or any(s.name.startswith(("head.", "clef.")) for s in p.signs)) for p in self.pages)
        total, lost = sum(b.count for b in self.bars), sum(b.count for b in self.doubtful)
        too_much = lost > max(4, 0.1 * total) or 2 * lost > total  # a few bars weigh less in a long part than in a short one
        return "unclear" if unread or too_much or len(self.bars) < len(self.staffs) else "vector"


# ---------------------------------------------------------------- staves

def find_staffs(page: Page) -> list[Staff]:
    rows: list[list] = []
    flat = sorted((l for l in page.lines if abs(l.y0 - l.y1) < 0.15 and l.x1 - l.x0 > 6), key=lambda l: l.y0)
    for line in flat:
        if rows and line.y0 - rows[-1][0] < 0.3:
            rows[-1][1].append(line)
        else:
            rows.append([line.y0, [line]])
    full = []
    for _, lines in rows:
        merged: list[list] = []
        for line in sorted(lines, key=lambda l: l.x0):
            if merged and line.x0 <= merged[-1][1] + 1.5:
                merged[-1][1] = max(merged[-1][1], line.x1)
                merged[-1][2].append(line)
            else:
                merged.append([line.x0, line.x1, [line]])
        for x0, x1, parts in merged:
            if x1 - x0 > 0.08 * page.width:
                weight = sum(p.x1 - p.x0 for p in parts)
                full.append((sum(p.y0 * (p.x1 - p.x0) for p in parts) / weight, x0, x1, parts))
    staffs, used = [], set()
    for i, (y, x0, x1, _) in enumerate(full):
        if i in used:
            continue
        chain = [i]
        for j in range(i + 1, len(full)):
            if j in used or abs(full[j][1] - x0) > 3 or abs(full[j][2] - x1) > 3:
                continue
            gap = full[j][0] - full[chain[-1]][0]
            want = full[chain[1]][0] - full[chain[0]][0] if len(chain) > 1 else None
            if (want is None and 2 < gap < 20) or (want is not None and abs(gap - want) < 0.12 * want):
                chain.append(j)
            elif want is None or gap > 1.3 * want:
                break
            if len(chain) == 5:
                break
        if len(chain) == 5:
            used.update(chain)
            for j in chain:
                for part in full[j][3]:
                    part.used = "staff"
            staffs.append(Staff(page, [full[j][0] for j in chain], x0, x1))
    return sorted(staffs, key=lambda s: (s.top, s.x0))


def nearest(staffs: list[Staff], x: float, y: float) -> int | None:
    ranked = [((max(s.top - y, y - s.bottom, 0) + max(s.x0 - x, x - s.x1, 0)) / s.ss, i) for i, s in enumerate(staffs)]
    return min(ranked)[1] if ranked and min(ranked)[0] < REACH else None


def ledger_lines(staff: Staff, s: Sign, ledgers: list[Line]) -> tuple[list[Line], int]:
    """The ledger lines a head needs on this staff: those that are there, and how many there should be."""
    pos = round(staff.pos(s.y))
    places = range(10, pos + 1, 2) if pos >= 10 else range(-2, pos - 1, -2) if pos <= -2 else ()
    found = []
    for p in places:
        y = staff.bottom - p * staff.ss / 2
        hit = [l for l in ledgers if abs(l.y0 - y) < 0.2 * staff.ss and l.x0 - 0.1 * staff.ss < s.cx < l.x1 + 0.1 * staff.ss]
        if hit:
            found.append(hit[0])
    return found, len(places)
