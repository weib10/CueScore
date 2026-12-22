"""A tiny engraver for the tests: draws a line of music into a PDF, with a music font made on the spot or as bare outlines.

No real score is kept in this repository. The signs come from vector_read/signs.json.
"""
from __future__ import annotations

import io
import json
from pathlib import Path

import pymupdf
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.svgLib.path import parse_path

from vector_read.shapes import Flat

FACE = "Leland"
PATHS = {}
for _name, _face, _code, _path in json.loads(Path(__file__).with_name("vector_read").joinpath("signs.json").read_text(encoding="utf-8")):
    if _face == FACE:
        PATHS.setdefault(_name, (int(_code, 16), _path))
STEPS = "CDEFGAB"


def bracketed(path: str) -> str:
    """The sign between round brackets, as one glyph."""
    return ("M-120 380C-220 200 -220 -200 -120 -380L-105 -370C-180 -190 -180 190 -105 370Z" + path
            + "M370 380C470 200 470 -200 370 -380L355 -370C430 -190 430 190 355 370Z")


def make_font(own_codes: bool) -> tuple[bytes, dict[str, str]]:
    """A font with every sign, and the character for each. own_codes: characters that say nothing, only the shape tells."""
    signs = dict(PATHS) | {"(flat)": (0xF7F0, bracketed(PATHS["acc.flat"][1])), "blob": (0xF7F1, "M0 -300L250 -300L250 300L0 300ZM80 -200L80 200L170 200L170 -200Z")}
    glyphs, cmap, chars = {".notdef": T2CharStringPen(600, None).getCharString()}, {}, {}
    for k, (name, (code, path)) in enumerate(signs.items()):
        pen = T2CharStringPen(600, None)
        parse_path(path, pen)
        glyphs[f"g{k}"] = pen.getCharString()
        code = 0xF000 + k if own_codes else code
        cmap[code], chars[name] = f"g{k}", chr(code)
    build = FontBuilder(1000, isTTF=False)
    build.setupGlyphOrder(list(glyphs))
    build.setupCharacterMap(cmap)
    build.setupCFF("TestSigns", {"FullName": "TestSigns"}, glyphs, {})
    build.setupHorizontalMetrics({n: (600, 0) for n in glyphs})
    build.setupHorizontalHeader(ascent=1000, descent=-1000)
    build.setupNameTable({"familyName": "TestSigns", "styleName": "Regular"})
    build.setupOS2()
    build.setupPost()
    data = io.BytesIO()
    build.save(data)
    return data.getvalue(), chars


class Sheet:
    """One page. Heights are given as steps above the bottom line of the staff (0 = E4 with a treble clef)."""

    def __init__(self, signs: str = "smufl", ss: float = 5.0):
        self.doc, self.ss, self.signs = pymupdf.open(), ss, signs
        self.new_page()

    def new_page(self) -> None:
        self.page = self.doc.new_page()
        if self.signs != "outlines":
            data, self.chars = make_font(self.signs == "unknown")
            self.page.insert_font(fontname="Signs", fontbuffer=data)

    def staff(self, y: float, x0: float = 50, x1: float = 545, clef: str = "clef.G") -> None:
        self.top, self.x0, self.x1 = y, x0, x1
        for k in range(5):
            self.page.draw_line((x0, y + k * self.ss), (x1, y + k * self.ss), width=0.5)
        if clef:
            self.sign(clef, x0 + 4, 2 if clef == "clef.G" else 6)

    def y(self, step: float) -> float:
        return self.top + 4 * self.ss - step * self.ss / 2

    def sign(self, name: str, x: float, step: float, size: float = 1.0) -> None:
        self.at(name, x, self.y(step), size)

    def at(self, name: str, x: float, y: float, size: float = 1.0) -> None:
        em = 4 * self.ss * size
        if self.signs != "outlines":
            self.page.insert_text((x, y), self.chars[name], fontname="Signs", fontsize=em)
            return
        pen = Flat()
        parse_path(PATHS[name][1], pen)
        shape = self.page.new_shape()
        for contour in pen.contours:
            points = [pymupdf.Point(x + px * em / 1000, y - py * em / 1000) for px, py in contour]
            shape.draw_polyline(points + [points[0]])
        shape.finish(fill=(0, 0, 0), color=None, even_odd=True)
        shape.commit()

    def note(self, x: float, step: int, kind: str = "black", up: bool | None = None, flag: int = 0, size: float = 1.0) -> float:
        """A head, its stem and its ledger lines. Returns the x of the stem."""
        self.sign(f"head.{kind}", x, step, size)
        for p in [*range(10, step + 1, 2), *range(-2, step - 1, -2)]:
            self.page.draw_line((x - 0.4 * self.ss, self.y(p)), (x + 1.6 * self.ss, self.y(p)), width=0.6)
        if kind == "whole":
            return x
        up = step < 4 if up is None else up
        width = {"black": 1.18, "half": 1.18}[kind] * self.ss * size
        sx, tip = (x + width - 0.05 * self.ss, self.y(step + 7 * size)) if up else (x + 0.05 * self.ss, self.y(step - 7 * size))
        self.page.draw_line((sx, self.y(step)), (sx, tip), width=0.6)
        if flag:
            self.at(f"flag.{flag}.{'up' if up else 'down'}", sx - 0.05 * self.ss, tip, size)
        return sx

    def beam(self, x0: float, x1: float, step: float) -> None:
        y = self.y(step)
        self.page.draw_rect((x0 - 0.2, y - 0.25 * self.ss, x1 + 0.2, y + 0.25 * self.ss), color=None, fill=(0, 0, 0))

    def bar(self, x: float) -> None:
        self.page.draw_line((x, self.top), (x, self.top + 4 * self.ss), width=0.8)

    def final(self) -> None:
        self.bar(self.x1 - 4)
        self.page.draw_rect((self.x1 - 2.5, self.top, self.x1, self.top + 4 * self.ss), color=None, fill=(0, 0, 0))

    def curve(self, x0: float, x1: float, step: float, above: bool = True) -> None:
        """A tie or a slur, tips at this height."""
        y, bow = self.y(step), (-1.6 if above else 1.6) * self.ss
        third = (x1 - x0) / 3
        shape = self.page.new_shape()
        shape.draw_bezier((x0, y), (x0 + third, y + bow), (x1 - third, y + bow), (x1, y))
        shape.draw_bezier((x1, y), (x1 - third, y + bow * 0.8), (x0 + third, y + bow * 0.8), (x0, y))
        shape.finish(fill=(0, 0, 0), color=None)
        shape.commit()

    def text(self, x: float, y: float, words: str, size: float = 10, font: str = "tiro") -> float:
        """Ordinary words. Returns where they end."""
        self.page.insert_text((x, y), words, fontname=font, fontsize=size)
        return x + pymupdf.get_text_length(words, fontname=font, fontsize=size)

    def time(self, x: float, upper: int, lower: int) -> None:
        self.sign(f"digit.{upper}", x, 6)
        self.sign(f"digit.{lower}", x, 2)

    def save(self, path: Path) -> Path:
        self.doc.save(path)
        return path


def spell(score) -> list[str]:
    """What was read, one string a bar: 'A4/1 rest/1'. ~ in front: tied to the note before."""
    out = []
    for bar in score.bars:
        words = []
        for e in sorted(bar.events, key=lambda e: (e.voice, e.onset, not e.grace, e.x)):
            heads = "+".join(("~" if h.tie_stop else "") + STEPS[h.diatonic % 7] + {0: "", 1: "#", -1: "b"}[h.alter] + str(h.diatonic // 7) for h in e.heads)
            words.append(("cue " if e.cue else "grace " if e.grace else "") + (heads or "rest") + f"/{float(bar.nominal if e.whole_bar else e.length):g}")
        out.append(" ".join(words) or f"rest x{bar.count}")
    return out
