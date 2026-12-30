"""What is drawn on a PDF page: music signs, words, tempo marks, lines, filled shapes and curves, with exact places.

Nothing is rendered and no image is looked at. Coordinates are page points, y grows downwards.
"""
from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass

import pymupdf

from .model import Curve, Line, Page, Shape, Sign, Tempo, Words, find_staffs
from .shapes import FontOutlines, box_of, identify, in_brackets, is_bracket, is_equals_sign, locate, resembles

pymupdf.TOOLS.set_subset_fontnames(True)
SMUFL = {  # the codes of fonts that follow the SMuFL standard say what the sign is
    0xE0A4: "head.black", 0xE0A3: "head.half", 0xE0A2: "head.whole", 0xE0A0: "head.breve", 0xE240: "flag.1.up",
    0xE241: "flag.1.down", 0xE242: "flag.2.up", 0xE243: "flag.2.down", 0xE244: "flag.3.up", 0xE245: "flag.3.down",
    0xE260: "acc.flat", 0xE261: "acc.natural", 0xE262: "acc.sharp", 0xE263: "acc.dsharp", 0xE264: "acc.dflat",
    0xE4E2: "rest.breve", 0xE4E3: "rest.block", 0xE4E4: "rest.block", 0xE4E5: "rest.quarter", 0xE4E6: "rest.eighth",
    0xE4E7: "rest.16th", 0xE4E8: "rest.32nd", 0xE4F4: "rest.block", 0xE4F5: "rest.block", 0xE050: "clef.G",
    0xE062: "clef.F", 0xE05C: "clef.C", 0xE08A: "time.common", 0xE08B: "time.cut", 0xE1E7: "dot", 0xE4A2: "dot",
    0xE4A3: "dot", 0xE044: "dot", 0xE047: "segno", 0xE048: "coda", 0xE4A0: "art.accent", 0xE4A1: "art.accent",
    0xE4A4: "art.tenuto", 0xE4A5: "art.tenuto", 0xE4AC: "art.marcato", 0xE4AD: "art.marcato.below",
    0xE4C0: "fermata", 0xE4C1: "fermata.below", 0xE566: "trill", 0xE4D1: "caesura", 0xE4CE: "breath",
    **{0xE520 + k: f"dyn.{mark}" for k, mark in enumerate(("p m f r s z n pppppp ppppp pppp ppp pp mp mf pf ff fff ffff fffff ffffff "
                                                           "fp fz sf sfp sfpp sfz sfzp sffz rf rfz").split())},
    **{0xE080 + n: f"digit.{n}" for n in range(10)}, **{0xE880 + n: f"tuplet.{n}" for n in range(10)},
}
LEGACY = {  # the layout most older music fonts share (Sonata, Petrucci, Maestro, Opus ...): only what is common to all
    "œ": "head.black", "˙": "head.half", "w": "head.whole", "&": "clef.G", "?": "clef.F", "B": "clef.C",
    "#": "acc.sharp", "b": "acc.flat", "n": "acc.natural", "Œ": "rest.quarter", "‰": "rest.eighth", "≈": "rest.16th",
    "Ó": "rest.block", "∑": "rest.block", "j": "flag.1.up", "J": "flag.1.down", "r": "flag.2.up", "R": "flag.2.down",
    "c": "time.common", "C": "time.cut", "U": "fermata", "u": "fermata.below", "%": "segno", "Þ": "coda",
    ">": "art.accent", "^": "art.marcato", "-": "art.tenuto", ".": "dot", "Ÿ": "trill",
    "p": "dyn.p", "f": "dyn.f", "F": "dyn.mf", "P": "dyn.mp", "ƒ": "dyn.ff", "π": "dyn.pp",
    **{str(n): f"digit.{n}" for n in range(10)},
}
NOTES = {  # notes that stand in a line of text: SMuFL's two ranges for that, and Unicode
    0xECA2: "whole", 0xECA3: "half", 0xECA4: "half", 0xECA5: "quarter", 0xECA6: "quarter", 0xECA7: "eighth", 0xECA8: "eighth", 0xECA9: "16th", 0xECAA: "16th",
    0xE1D2: "whole", 0xE1D3: "half", 0xE1D4: "half", 0xE1D5: "quarter", 0xE1D6: "quarter", 0xE1D7: "eighth", 0xE1D8: "eighth", 0xE1D9: "16th", 0xE1DA: "16th",
    0x1D15D: "whole", 0x1D15E: "half", 0x1D15F: "quarter", 0x2669: "quarter", 0x1D160: "eighth", 0x266A: "eighth", 0x1D161: "16th",
}
DOTS = "\uecb7\ue1e7."
DYNAMICS = {"pppp", "ppp", "pp", "p", "mp", "mf", "f", "ff", "fff", "ffff", "fp", "sf", "sfz", "sffz", "sfp", "fz", "rf", "rfz"}
ABOUT = r"(?:(?:circa|ca|c|approx|about|env)\b\.?|約)?"
NUMBER = re.compile(rf"[\s(]*{ABOUT}\s*(\d{{2,3}}(?:\.\d+)?)(?:\s*[-\u2013\u2014~\u301c]\s*(\d{{2,3}}))?\s*{ABOUT}\s*\)?", re.I)
SLOWING = re.compile(r"\b(?:rit(?:ard|en|\b)|rall(?:ent|\b)|acc?el|string(?:endo|\.)|(?:al|s)larg|calando|morendo)", re.I)
SURE, LIKELY = 0.60, 0.45
MUSIC_NAMES = r"Leland|Bravura|Petaluma|Gonville|Gootville|Emmentaler|MScore|Feta|Chaconne|Opus|Leonardo|Maestro|Petrucci|Sonata|Engraver|Finale"


def glyph_path(contours, box) -> str:
    """Keep all contours, including the holes of open noteheads."""
    left, bottom, right, top = box
    if right <= left or top <= bottom:
        return ""
    return "".join("M" + "L".join(f"{(x-left)/(right-left):.4f} {(top-y)/(top-bottom):.4f}" for x, y in ring) + "Z"
                   for ring in contours if len(ring) >= 3)


class Namer:
    """Names the glyphs of the fonts in one PDF."""

    def __init__(self, doc):
        self.doc, self.fonts, self.known = doc, {}, {}
        self.paths: dict[tuple[int, int, int], str] = {}
        self.used: dict[str, set] = {}  # font name without the subset letters: the glyphs the document uses from it
        self.music: dict[str, bool] = {}
        self.likenesses: dict[tuple, tuple[str, float]] = {}
        for page in doc:
            xrefs = {f[3]: f[0] for f in page.get_fonts(full=True)}
            for span in page.get_texttrace():
                if span["font"] in xrefs:
                    glyphs = self.used.setdefault(span["font"].split("+")[-1], set())
                    glyphs.update((xrefs[span["font"]], c[1], c[0]) for c in span["chars"])
        self.notes: Counter = Counter()

    def is_music(self, font: str) -> bool:
        """A music font is known by what it draws, not by its name: note heads, clefs, accidentals, rests."""
        base = font.split("+")[-1]
        if base not in self.music:
            found = set()
            for xref, gid, code in sorted(self.used.get(base, ()))[:150]:
                if code in SMUFL:
                    found.add(SMUFL[code])
                    continue
                contours = self.outline(xref, gid)
                if contours:
                    name, score = identify([[(4 * x, 4 * y) for x, y in c] for c in contours])[0]
                    if score >= 0.7:
                        found.add(name)
            telling = {n for n in found if n.startswith(("head.", "clef.", "acc.", "rest.quarter", "rest.eighth", "flag."))}
            kinds = {n.split(".")[0] for n in telling}  # a very plain part has no more than whole notes and a clef
            self.music[base] = len(telling) >= 3 or {"head", "clef"} <= kinds or (bool(found) and "Text" not in base and bool(re.search(MUSIC_NAMES, base)))
        return self.music[base]

    def likeness(self, xref: int | None, gid: int, prefixes: tuple[str, ...]) -> tuple[str, float]:
        """Which of some signs a character of a text font is, going by its outline."""
        key = (xref, gid, prefixes)
        if key not in self.likenesses:
            contours = self.outline(xref, gid) if xref else []
            self.likenesses[key] = resembles(contours, prefixes) if contours else ("", 0.0)
        return self.likenesses[key]

    def outline(self, xref: int, gid: int):
        if xref not in self.fonts:
            _, ext, _, data = self.doc.extract_font(xref)
            if not data:  # a standard font that is not in the file: ordinary text
                self.fonts[xref] = None
                return []
            try:
                self.fonts[xref] = FontOutlines(data, ext)
            except Exception as error:  # noqa: BLE001 - told in the notes; its signs stay unknown
                self.notes[f"font {xref} ({ext}) unreadable: {error}"] += 1
                self.fonts[xref] = None
        font = self.fonts[xref]
        return font.contours(gid) if font else []

    def name(self, xref: int, gid: int, code: int):
        key = (xref, gid, code)
        if key not in self.known:
            contours = self.outline(xref, gid)
            if not contours:
                self.known[key] = ("", 0.0, None)
                return self.known[key]
            ems = [[(4 * x, 4 * y) for x, y in c] for c in contours]
            box = box_of(contours)
            ranked = identify(ems, 8)
            name, score = ranked[0]
            told = None
            scores = dict(ranked)
            if code in SMUFL:
                name, score = SMUFL[code], 1.0
            else:
                told = LEGACY.get(chr(code)) if code != 0xFFFD else None
                if told and told != name and scores.get(told, 0) >= LIKELY:
                    name, score = told, scores[told]
                elif told and told != name and score < SURE:
                    self.notes[f"code {chr(code)!r} says {told}, shape says {name} {score:.2f}"] += 1
            if name.startswith("head.") and name != "head.x" and score < 0.9:  # holes and width settle which head it is
                width = 4 * (box[2] - box[0])
                name = "head.black" if len(ems) == 1 else "head.half" if len(ems) == 2 and width < 1.55 else \
                    "head.whole" if len(ems) == 2 else name
            sure = settled(ranked) or score >= SURE or (score >= LIKELY and (told == name or name.startswith("head.")))
            if not sure and in_brackets(ems)[1] >= SURE:
                (name, score), sure = in_brackets(ems), True
            elif not sure and is_bracket(ems):
                name, score, sure = "bracket", 1.0, True
            if sure and name.startswith(("head.", "rest.")):
                self.paths[key] = glyph_path(contours, box)
            self.known[key] = (name if sure else "", score, box)
        return self.known[key]


def read_page(page, namer: Namer) -> Page:
    out = Page(page.number + 1, page.rect.width, page.rect.height)
    out.picture = sum(abs(pymupdf.Rect(i["bbox"]) & page.rect) for i in page.get_image_info()) > 0.3 * abs(page.rect)  # often cut into strips
    fonts = {f[3]: f[0] for f in page.get_fonts(full=True)}
    glyphs: dict[tuple[float, float], tuple[int | None, int]] = {}  # where a letter stands: its font and its glyph
    nameless: set[tuple[float, float]] = set()  # letters the file gives no code for
    for span in page.get_texttrace():
        name = span["font"]
        base = name.split("+")[-1]
        if name in fonts and namer.is_music(name):
            for code, gid, (x, y), _ in span["chars"]:
                sign, score, box = namer.name(fonts[name], gid, code)
                if box is None:
                    continue
                s = span["size"]
                out.signs.append(Sign(sign, x, y, s, (x + box[0] * s, y - box[3] * s, x + box[2] * s, y - box[1] * s), score, base, code,
                                      glyph_path=namer.paths.get((fonts[name], gid, code), "")))
        else:
            for code, gid, (x, y), b in span["chars"]:
                glyphs[x, y] = (fonts.get(name), gid)
                if code == 0xFFFD:
                    nameless.add((x, y))
                sign = SMUFL.get(code, "")  # words may carry a music sign of their own (Edwin, BravuraText)
                if sign in ("segno", "coda") or sign.startswith("dyn."):
                    out.signs.append(Sign(sign, x, y, span["size"], tuple(b), 1.0, base, code))
    extension_lines(out)
    letters: list[Letter] = []
    for block in page.get_text("rawdict")["blocks"]:
        for line in block.get("lines", []):
            before = None
            for sp in line["spans"]:
                said = "".join(c["c"] for c in sp["chars"])
                if not said.strip() or namer.is_music(sp["font"]):
                    continue
                mine = []
                for c in sp["chars"]:
                    if c["c"] != " ":
                        mine.append(Letter(c["c"], c["bbox"][0], c["bbox"][2], c["origin"][1], sp["size"], *glyphs.get(tuple(c["origin"]), (None, 0))))
                    elif tuple(c["origin"]) in glyphs:  # a space that is in the file, not one that was made up for a gap
                        last = (mine or letters or [None])[-1]
                        if last and abs(c["origin"][1] - last.y) < 0.1 and -0.1 < c["bbox"][0] - last.reach < 0.2 * sp["size"]:
                            last.reach = c["bbox"][2]
                letters += mine
                if said.strip() in DYNAMICS and all(namer.likeness(c.xref, c.gid, (f"dyn.{c.char}",))[1] >= 0.7 for c in mine):
                    out.signs.append(Sign(f"dyn.{said.strip()}", sp["bbox"][0], sp["chars"][0]["origin"][1], sp["size"], tuple(sp["bbox"]), 1.0, sp["font"].split("+")[-1], 0))
                    before = None
                    continue
                if before and 0 <= sp["bbox"][0] - before.x1 + 0.5 < 0.6 * sp["size"]:
                    gap = " " if said[0] == " " or sp["bbox"][0] - before.x1 > 0.12 * sp["size"] or before.open else ""
                    before.text += gap + said.strip()
                    before.x1, before.y0, before.y1 = sp["bbox"][2], min(before.y0, sp["bbox"][1]), max(before.y1, sp["bbox"][3])
                else:
                    before = Words(said.strip(), *sp["bbox"], sp["size"], sp["font"].split("+")[-1])
                    out.words.append(before)
                before.coded = before.coded and not any(tuple(c["origin"]) in nameless for c in sp["chars"])
                before.open = said[-1] == " "
                for c in mine:
                    c.words = before
    for d in page.get_drawings():
        kinds = Counter(i[0] for i in d["items"])
        width = d["width"] or 0.0
        if d["type"] == "f" and d["fill"] and min(d["fill"]) > 0.95:
            continue  # white: the paper, or something painted over
        fill, stroke = "f" in d["type"], "s" in d["type"]
        if "c" in kinds:
            if stroke and not fill and d["dashes"] not in (None, "", "[] 0"):
                for piece in dashed_curves(d["items"]):
                    add_curve(out, {**d, "items": piece}, dashed=True)
            else:
                add_curve(out, d)
            continue
        if not fill:
            for item in d["items"]:
                if item[0] == "l":
                    add_line(out, item[1], item[2], width)
                elif item[0] in ("re", "qu"):
                    out.boxes.append(tuple(item[1].rect if item[0] == "qu" else item[1]))
            continue
        for item in d["items"]:
            if item[0] == "re":
                r = item[1]
                add_filled(out, [(r.x0, r.y0), (r.x1, r.y0), (r.x1, r.y1), (r.x0, r.y1)])
            elif item[0] == "qu":
                q = item[1]
                add_filled(out, [tuple(q.ul), tuple(q.ur), tuple(q.lr), tuple(q.ll)])
        pieces: list[list[tuple[float, float]]] = []  # one path may hold several shapes, such as two tremolo strokes
        for item in d["items"]:
            if item[0] == "l":
                a, b = (item[1].x, item[1].y), (item[2].x, item[2].y)
                if not pieces or max(abs(pieces[-1][-1][0] - a[0]), abs(pieces[-1][-1][1] - a[1])) > 1e-3:
                    pieces.append([a])
                pieces[-1].append(b)
        for points in pieces:
            if len(points) > 2:
                if max(abs(points[0][0] - points[-1][0]), abs(points[0][1] - points[-1][1])) < 1e-3:
                    points.pop()
                add_filled(out, points)
    out.tempos = find_tempos(out, letters, namer)
    return out


def settled(ranked: list[tuple[str, float]]) -> bool:
    """The best likeness is beyond doubt: good in itself, or fair while no other sign comes anywhere near it."""
    score, second = ranked[0][1], ranked[1][1] if len(ranked) > 1 else 0.0
    return score >= SURE or (score >= 0.42 and score - second > 0.15)


@dataclass
class Letter:
    char: str
    x0: float
    x1: float
    y: float  # the line it stands on
    size: float
    xref: int | None = None
    gid: int = 0
    sign: Sign | None = None  # set when it comes from a music font
    reach: float = 0.0  # its right side, the spaces after it included
    words: Words | None = None  # the text it is part of

    def __post_init__(self) -> None:
        self.reach = self.x1


def spell(letters: list[Letter]) -> str:
    """Letters as text: a gap between two of them is a space."""
    return "".join((" " if k and c.x0 - letters[k - 1].x1 > 0.12 * c.size else "") + c.char for k, c in enumerate(letters))


def find_tempos(out: Page, letters: list[Letter], namer: Namer) -> list[Tempo]:
    """Note = number. The note may be a letter of a text font or a sign of the music font, and so may its dot."""
    def text_note(c: Letter) -> str:
        if len(c.char) == 1 and ord(c.char) in NOTES:
            return NOTES[ord(c.char)]
        name, score = namer.likeness(c.xref, c.gid, ("note.",))
        return name[5:] if score >= 0.75 else ""

    row = sorted(letters + [Letter("." if s.name == "dot" else "", s.box[0], s.box[2], s.y, s.size, sign=s) for s in out.signs if s.name.startswith(("note.", "dot"))],
                 key=lambda c: c.x0)
    found, marks = [], []

    def framed(c: Letter) -> bool:
        return any(b[0] - 1 < (c.x0 + c.x1) / 2 < b[2] + 1 and b[1] - 1 < c.y - 0.3 * c.size < b[3] + 1 and b[2] - b[0] < 60 for b in out.boxes)

    def beside(c: Letter, step: int, reach: float) -> Letter | None:
        """The next letter on the same line, to the left (-1) or to the right (1)."""
        gaps = [(o.x0 - c.reach if step > 0 else c.x0 - o.reach, k) for k, o in enumerate(row) if o is not c and abs(o.y - c.y) < 0.35 * c.size
                and (o.x0 + o.x1 - c.x0 - c.x1) * step > 0]
        near = [g for g in gaps if g[0] < reach * c.size]
        return row[min(near)[1]] if near else None

    for c in letters:
        if c.char not in ("=", "\u2248") and not (c.xref and not c.char.isalnum() and is_equals_sign(namer.outline(c.xref, c.gid))):
            continue
        dots, note = [], beside(c, -1, 1.2)
        while note and note.char and note.char in DOTS:
            dots.append(note)
            note = beside(note, -1, 0.6)
        unit = (note.sign.name[5:] if note.sign and note.sign.name.startswith("note.") else "" if note.sign else text_note(note)) if note else ""
        if not unit:
            continue
        said, last, behind = "", c, []
        while len(said) < 24 and (after := beside(last, 1, 1.0)):
            said += (" " if after.x0 - last.x1 > 0.12 * c.size else "") + after.char
            last = after
            behind.append((len(said), after))
        number = NUMBER.match(said)
        title = [note]  # "Allegro" in front of it: the line of text begins at the beat it is meant for
        while (before := beside(title[0], -1, 0.5)) and 0.75 < before.size / c.size < 1.34 and not framed(before):
            title.insert(0, before)
        other = max((k for k, t in enumerate(title) if t.char == "="), default=None)
        if other is not None:  # the tempo before this one stands just as close
            title = [t for t in title[other + 1:-1] if not (t.char.isdigit() or t.char in ".()")] + [note]
        slowing = SLOWING.search(spell(title))  # "poco rit." belongs to the notes before
        start = note if slowing else title[0]
        count = (float(number[1]) + float(number[2] or number[1])) / 2 if number else None
        words = [] if slowing or count is None else list({id(t.words): t.words for t in title[:-1] if t.words}.values())
        found.append(Tempo(start.x0, c.y, unit, len(dots), count, words))
        marks += [*(t for t in title[-2:-1] if t.char == "("), note, *dots, c, *(b for end, b in behind if number and end <= number.end())]
    for s in out.signs:
        if s.name.startswith("note.") and any(s is c.sign for c in marks):
            s.used = "tempo"
    for w in {id(c.words): c.words for c in marks if c.words}.values():  # the mark is no longer part of the text
        rest = [c for c in letters if c.words is w and not any(c is m for m in marks)]
        w.text = spell(rest).strip()
        if w.text:
            w.x0, w.x1 = rest[0].x0, rest[-1].x1
        else:
            w.used = "tempo"
    return found


def extension_lines(out: Page) -> None:
    """A trill's wavy line is one small sign printed again and again, touching: it is a line, not music signs."""
    rows: dict[tuple, list[Sign]] = {}
    for s in out.signs:
        if not s.name.startswith(("head.", "acc.", "clef.", "flag.", "digit.", "rest.quarter", "rest.eighth", "rest.16th")):
            rows.setdefault((s.font, s.code, round(s.y, 1)), []).append(s)
    for row in rows.values():
        row.sort(key=lambda s: s.x)
        run = [row[0]]
        for s in row[1:] + [None]:
            if s is not None and s.x - run[-1].x < 0.28 * s.size:  # closer than any two notes can stand
                run.append(s)
                continue
            if len({round(part.x, 1) for part in run}) >= 3:  # two voices may print the same dots twice
                for part in run:
                    part.name, part.used = "extension", "extension"
            run = [s]


def add_line(out: Page, a, b, width: float) -> None:
    if (a.x, a.y) > (b.x, b.y):
        a, b = b, a
    if width > 1.4:  # a thick stroke is a filled bar: the long-rest bar, a final bar line, a beam
        h = width / 2
        if abs(a.x - b.x) < 0.1:
            y0, y1 = sorted((a.y, b.y))
            add_filled(out, [(a.x - h, y0), (a.x + h, y0), (a.x + h, y1), (a.x - h, y1)])
        else:
            add_filled(out, [(a.x, a.y - h), (b.x, b.y - h), (b.x, b.y + h), (a.x, a.y + h)])
        return
    if abs(a.x - b.x) < 0.1 and a.y > b.y:
        a, b = b, a
    out.lines.append(Line(a.x, a.y, b.x, b.y, width))


def add_filled(out: Page, points) -> None:
    shape = Shape([(float(x), float(y)) for x, y in points])
    x0, y0, x1, y1 = shape.box
    w, h = x1 - x0, y1 - y0
    if h <= 1.2 and w > 2.5 * h:
        out.lines.append(Line(x0, (y0 + y1) / 2, x1, (y0 + y1) / 2, h))
    elif w <= 1.2 and h > 2.5 * w:
        out.lines.append(Line((x0 + x1) / 2, y0, (x0 + x1) / 2, y1, w))
    else:
        out.shapes.append(shape)


def dashed_curves(items) -> list[list]:
    """Dashed slurs are drawn with the pen, and several may share one path: a new one begins where the pen was lifted."""
    pieces: list[list] = []
    for item in items:
        if item[0] == "c":
            if pieces and abs(pieces[-1][-1][4].x - item[1].x) + abs(pieces[-1][-1][4].y - item[1].y) < 0.1:
                pieces[-1].append(item)
            else:
                pieces.append([item])
    return pieces


def add_curve(out: Page, d, dashed: bool = False) -> None:
    points = []
    for item in d["items"]:
        if item[0] == "c":
            p0, p1, p2, p3 = item[1:5]
            for i in range(13):
                t = i / 12
                u = 1 - t
                points.append(tuple(u**3 * p0[k] + 3 * u * u * t * p1[k] + 3 * u * t * t * p2[k] + t**3 * p3[k] for k in (0, 1)))
        elif item[0] == "l":
            points += [tuple(item[1]), tuple(item[2])]
        elif item[0] == "re":
            r = item[1]
            points += [(r.x0, r.y0), (r.x1, r.y1)]
    x0, x1 = min(p[0] for p in points), max(p[0] for p in points)
    w, curves = x1 - x0, sum(1 for i in d["items"] if i[0] == "c")
    if curves > 4 or w < 3:
        out.odd.append((x0, min(p[1] for p in points), x1, max(p[1] for p in points), d["type"], curves))
        return
    edge = max(0.02 * w, 0.05)
    left = [p for p in points if p[0] <= x0 + edge]
    right = [p for p in points if p[0] >= x1 - edge]
    ly, ry = sum(p[1] for p in left) / len(left), sum(p[1] for p in right) / len(right)
    middle = [p[1] - (ly + (ry - ly) * (p[0] - x0) / w) for p in points if x0 + 0.35 * w <= p[0] <= x0 + 0.65 * w]
    bulge = -sum(middle) / len(middle) if middle else 0.0
    for other in out.curves:  # some programs fill the slur and then draw its edge
        if abs(other.left[0] - x0) < 0.6 and abs(other.right[0] - x1) < 0.6 and abs(other.left[1] - ly) < 1 and abs(other.right[1] - ry) < 1:
            return
    out.curves.append(Curve((x0, ly), (x1, ry), bulge, dashed))


def outline_signs(page, out: Page) -> None:
    """A PDF made by a print driver has no fonts: every sign is a drawing of its own. Known by their outline all the same."""
    staffs = find_staffs(out)
    for line in out.lines:
        line.used = ""  # they are looked for again later
    if not staffs:
        return
    ss, known = staffs[0].ss, {}
    upright = [l for l in out.lines if abs(l.x0 - l.x1) < 0.1]
    gone = []
    for d in page.get_drawings():
        if "f" not in d["type"] or (d["fill"] and min(d["fill"]) > 0.95):
            continue
        r, curves = d["rect"], sum(1 for i in d["items"] if i[0] == "c")
        w, h = (r.x1 - r.x0) / ss, (r.y1 - r.y0) / ss
        lines = sum(1 for i in d["items"] if i[0] == "l")
        if not 0.15 < w < 7.5 or not 0.1 < h < 8.5 or (curves <= 2 and lines < 6 and not any(i[0] == "re" for i in d["items"])):
            continue  # slurs, beams, lines
        if any(i[0] == "re" for i in d["items"]):
            touches = any(min(abs(l.x0 - r.x0), abs(l.x0 - r.x1)) < 0.15 * ss and l.y0 - 0.6 * ss < (r.y0 + r.y1) / 2 < l.y1 + 0.6 * ss for l in upright)
            if len(d["items"]) == 1 and 1.05 < w < 1.6 and 0.4 < h < 0.7 and not touches:  # a block on a staff line: a whole or a half rest
                out.signs.append(Sign("rest.block", r.x0, r.y1, 4 * ss, tuple(r), 1.0, "outline", 0, glyph_path="M0 0L1 0L1 1L0 1Z"))
                gone.append(tuple(r))
            continue
        contours: list[list[tuple[float, float]]] = []
        for i in d["items"]:
            a = i[1]
            if not contours or max(abs(contours[-1][-1][0] - a.x), abs(contours[-1][-1][1] - a.y)) > 1e-3:
                contours.append([(a.x, a.y)])
            if i[0] == "l":
                contours[-1].append((i[2].x, i[2].y))
            else:
                p0, p1, p2, p3 = i[1:5]
                contours[-1] += [tuple((1 - t)**3 * p0[k] + 3 * (1 - t)**2 * t * p1[k] + 3 * (1 - t) * t * t * p2[k] + t**3 * p3[k] for k in (0, 1)) for t in (0.2, 0.4, 0.6, 0.8, 1)]
        ems = [[((x - r.x0) / ss, (r.y1 - y) / ss) for x, y in c] for c in contours if len(c) > 2]
        key = tuple((round(x, 1), round(y, 1)) for c in ems for x, y in c[::2])
        if key not in known:
            ranked = identify(ems, 2) if ems else [("", 0.0)]
            name, score = ranked[0]
            clear = score - (ranked[1][1] if len(ranked) > 1 else 0) > 0.06
            sure = settled(ranked) or (score >= 0.5 and clear)
            if name.startswith("head.") and name != "head.x" and score < 0.9:
                name = "head.black" if len(ems) == 1 else "head.half" if len(ems) == 2 and w < 1.55 * max(h, 0.75) / 1.08 else "head.whole" if len(ems) == 2 else name
            if ems and not sure and resembles(ems, ("note.",))[1] >= 0.8:  # in a tempo mark, at a size of its own
                (name, score), sure = resembles(ems, ("note.",)), True
            known[key] = (name if sure else "", score)
        name, score = known[key]
        if not name:
            continue
        x, y = locate(name, (r.x0, -r.y1, r.x1, -r.y0))
        size = 4 * ss * (h / 1.1 if name.startswith("head.") else 1)
        out.signs.append(Sign(name, r.x0 if name.startswith("head.") else x, (r.y0 + r.y1) / 2 if name.startswith("head.") else -y, size, tuple(r), score, "outline", 0,
                              glyph_path=glyph_path(ems, (0, 0, r.width / ss, r.height / ss)) if name.startswith(("head.", "rest.")) else ""))
        gone.append(tuple(r))
    # the holes of a sharp or a natural are shapes of their own to the page reader
    out.shapes = [s for s in out.shapes if not any(g[0] - 0.2 <= s.box[0] and s.box[2] <= g[2] + 0.2 and g[1] - 0.2 <= s.box[1] and s.box[3] <= g[3] + 0.2 for g in gone)]
    out.curves = [c for c in out.curves if not any(g[0] - 0.1 <= c.left[0] and c.right[0] <= g[2] + 0.1 and g[1] - 0.1 <= c.left[1] <= g[3] + 0.1 for g in gone)]


def read_pdf(source) -> tuple[list[Page], Namer]:
    """source: a file, or a document that is already open."""
    doc = source if isinstance(source, pymupdf.Document) else pymupdf.open(source)
    for page in doc:
        if page.rotation:
            page.remove_rotation()  # looks the same, but its coordinates are now those the reader sees
    namer = Namer(doc)
    pages = [read_page(page, namer) for page in doc]
    if not any(s.name.startswith("head.") for p in pages for s in p.signs):
        for page, out in zip(doc, pages):
            outline_signs(page, out)
        namer.notes["no music font: signs known by their outlines"] += 1
    return pages, namer
