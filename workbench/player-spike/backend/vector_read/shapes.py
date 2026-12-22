"""Which music sign is this outline? Works from the shape alone, so a renumbered or unknown font is fine.

The reference shapes (signs.json, built by make_vector_signs.py) come from five open music fonts. Everything is measured in
staff spaces: 1 em of a music font is 4 staff spaces.
"""
from __future__ import annotations

import io
import json
import logging
import tempfile
from functools import lru_cache
from pathlib import Path

import numpy as np
from fontTools.cffLib import CFFFontSet
from fontTools.pens.basePen import BasePen
from fontTools.svgLib.path import parse_path
from fontTools.t1Lib import T1Font
from fontTools.ttLib import TTFont
from PIL import Image, ImageChops, ImageDraw

logging.getLogger("fontTools").setLevel(logging.ERROR)  # old fonts carry odd dates; nobody needs to hear of it
SIGNS = {
    "head.black": "E0A4", "head.half": "E0A3", "head.whole": "E0A2", "head.breve": "E0A0 E0A1", "head.x": "E0A9",
    "flag.1.up": "E240", "flag.1.down": "E241", "flag.2.up": "E242", "flag.2.down": "E243",
    "flag.3.up": "E244", "flag.3.down": "E245", "flag.4.up": "E246", "flag.4.down": "E247",
    "acc.flat": "E260", "acc.natural": "E261", "acc.sharp": "E262", "acc.dsharp": "E263", "acc.dflat": "E264",
    "rest.block": "E4E3 E4E4", "rest.breve": "E4E2", "rest.longa": "E4E1", "rest.quarter": "E4E5", "rest.eighth": "E4E6",
    "rest.16th": "E4E7", "rest.32nd": "E4E8", "rest.64th": "E4E9",
    "clef.G": "E050", "clef.F": "E062", "clef.C": "E05C", "clef.G8vb": "E052", "clef.G8va": "E053", "clef.perc": "E069",
    "time.common": "E08A", "time.cut": "E08B", "dot": "E1E7 E4A2 E044",
    "segno": "E047", "coda": "E048", "repeat.bar": "E500", "repeat.bar2": "E501",
    "art.accent": "E4A0", "art.tenuto": "E4A4", "art.marcato": "E4AC", "art.marcato.below": "E4AD",
    "art.portato": "E4B2 E4B3", "note.quarter": "E1D5 ECA5", "note.half": "E1D3 ECA3", "note.eighth": "E1D7 ECA7",
    "art.wedge": "E4A6", "art.wedge.below": "E4A7", "fermata": "E4C0", "fermata.below": "E4C1", "trill": "E566",
    "caesura": "E4D1", "breath": "E4CE", "turn": "E567", "mordent": "E56C", "mordent.lower": "E56D",
    "tremolo.1": "E220", "tremolo.2": "E221", "tremolo.3": "E222",
    "dyn.p": "E520", "dyn.m": "E521", "dyn.f": "E522", "dyn.r": "E523", "dyn.s": "E524", "dyn.z": "E525",
    "dyn.ppp": "E52A", "dyn.pp": "E52B", "dyn.mp": "E52C", "dyn.mf": "E52D", "dyn.ff": "E52F", "dyn.fff": "E530",
    "dyn.fp": "E534", "dyn.sf": "E536", "dyn.sfz": "E539", "dyn.fz": "E535",
    **{f"digit.{n}": f"E08{n}" for n in range(10)}, **{f"tuplet.{n}": f"E88{n}" for n in range(10)},
}
PX, W, H = 14, 8, 9  # pixels per staff space, canvas size in staff spaces


class Flat(BasePen):
    """An outline as closed polygons."""

    def __init__(self, glyphs=None):
        super().__init__(glyphs)
        self.contours: list[list[tuple[float, float]]] = []

    def _moveTo(self, p):
        self.contours.append([p])

    def _lineTo(self, p):
        self.contours[-1].append(p)

    def _curveToOne(self, a, b, c):
        p = self.contours[-1][-1]
        for i in range(1, 9):
            t = i / 8
            u = 1 - t
            self.contours[-1].append(tuple(u**3 * p[k] + 3 * u * u * t * a[k] + 3 * u * t * t * b[k] + t**3 * c[k] for k in (0, 1)))


def box_of(contours) -> tuple[float, float, float, float]:
    xs = [x for c in contours for x, _ in c]
    ys = [y for c in contours for _, y in c]
    return min(xs), min(ys), max(xs), max(ys)


def bitmap(contours) -> np.ndarray:
    """The filled shape, centred on its own box."""
    x0, y0, x1, y1 = box_of(contours)
    dx, dy = W / 2 - (x0 + x1) / 2, H / 2 - (y0 + y1) / 2
    total = Image.new("1", (W * PX, H * PX))
    for contour in contours:
        if len(contour) < 3:
            continue
        layer = Image.new("1", total.size)
        ImageDraw.Draw(layer).polygon([((x + dx) * PX, (y + dy) * PX) for x, y in contour], fill=1)
        total = ImageChops.logical_xor(total, layer)
    return np.asarray(total, dtype=bool)


@lru_cache(None)
def references() -> list[tuple[str, tuple[float, float, float, float], np.ndarray]]:
    """Every known sign: its name, where it lies around its own reference point, and its shape."""
    out = []
    for name, _, _, path in json.loads(Path(__file__).with_name("signs.json").read_text(encoding="utf-8")):
        pen = Flat()
        parse_path(path, pen)
        contours = [[(x / 250, y / 250) for x, y in c] for c in pen.contours]  # 1000 units to the em
        out.append((name, box_of(contours), bitmap(contours)))
    return out


def identify(contours, top: int = 1) -> list[tuple[str, float]]:
    """The best matching sign names with their overlap (1 = the same shape at the same size)."""
    x0, y0, x1, y1 = box_of(contours)
    w, h = x1 - x0, y1 - y0
    if w > W or h > H or w * h == 0:
        return [("", 0.0)]
    mine, best = bitmap(contours), {}
    for name, box, theirs in references():
        rw, rh = box[2] - box[0], box[3] - box[1]
        if not (0.55 < (w + 0.15) / (rw + 0.15) < 1.8 and 0.55 < (h + 0.15) / (rh + 0.15) < 1.8):
            continue
        union = np.count_nonzero(mine | theirs)
        score = np.count_nonzero(mine & theirs) / union if union else 0.0
        if score > best.get(name, 0):
            best[name] = score
    ranked = sorted(best.items(), key=lambda kv: -kv[1])
    return ranked[:top] or [("", 0.0)]


def resembles(contours, prefixes: tuple[str, ...]) -> tuple[str, float]:
    """The best match among some signs whatever its size: a text font carries notes and dynamics at a scale of its own."""
    x0, y0, x1, y1 = box_of(contours)
    best = ("", 0.0)
    for name, box, theirs in references():
        k = (box[3] - box[1]) / (y1 - y0) if y1 > y0 else 0
        if not name.startswith(prefixes) or not 0 < (x1 - x0) * k <= W:
            continue
        mine = bitmap([[(x * k, y * k) for x, y in c] for c in contours])
        score = float(np.count_nonzero(mine & theirs) / np.count_nonzero(mine | theirs))
        if score > best[1]:
            best = (name, score)
    return best


def in_brackets(contours) -> tuple[str, float]:
    """An accidental in brackets drawn as one sign: what is left without the outermost shape on either side."""
    if len(contours) < 3:
        return "", 0.0
    left, right = min(contours, key=lambda c: min(x for x, _ in c)), max(contours, key=lambda c: max(x for x, _ in c))
    for side in (left, right):
        x0, y0, x1, y1 = box_of([side])
        if y1 - y0 < 2 * (x1 - x0):
            return "", 0.0
    inner = [c for c in contours if c is not left and c is not right]
    name, score = identify(inner)[0] if inner else ("", 0.0)
    return (name, score) if name.startswith("acc.") else ("", 0.0)


def is_bracket(contours) -> bool:
    """A round bracket of any size: one thin upright shape whose middle bulges to one side."""
    if len(contours) != 1:
        return False
    x0, y0, x1, y1 = box_of(contours)
    w, h = x1 - x0, y1 - y0
    ends = [x for x, y in contours[0] if y < y0 + 0.1 * h or y > y1 - 0.1 * h]
    middle = [x for x, y in contours[0] if abs(y - (y0 + y1) / 2) < 0.15 * h]
    return h > 2.5 * w > 0 and bool(middle) and abs(sum(middle) / len(middle) - sum(ends) / len(ends)) > 0.4 * w


def is_equals_sign(contours) -> bool:
    boxes = [box_of([c]) for c in contours]
    return len(boxes) == 2 and all(b[2] - b[0] > 3 * (b[3] - b[1]) for b in boxes) and abs(boxes[0][0] - boxes[1][0]) < 0.1 * (boxes[0][2] - boxes[0][0]) \
        and (boxes[0][1] > boxes[1][3] or boxes[1][1] > boxes[0][3])


def locate(name: str, box: tuple[float, float, float, float]) -> tuple[float, float]:
    """The reference point of a sign known only by its outline: taken over from the open fonts. y grows upwards."""
    known = [p for n, p, _ in references() if n == name]
    fx = sorted(-p[0] / (p[2] - p[0]) for p in known)[len(known) // 2]
    fy = sorted(-p[1] / (p[3] - p[1]) for p in known)[len(known) // 2]
    return box[0] + fx * (box[2] - box[0]), box[1] + fy * (box[3] - box[1])


class FontOutlines:
    """Glyph outlines of one font embedded in a PDF, by glyph number, in ems."""

    def __init__(self, data: bytes, ext: str):
        self.order, self.glyphs, self.em = [], None, 1000
        if ext in ("cff", "cid"):
            fonts = CFFFontSet()
            fonts.decompile(io.BytesIO(data), None)
            top = fonts[fonts.fontNames[0]]
            self.order, self.glyphs = list(top.charset), top.CharStrings
        elif ext in ("ttf", "otf"):
            font = TTFont(io.BytesIO(data))
            self.order, self.glyphs, self.em = font.getGlyphOrder(), font.getGlyphSet(), font["head"].unitsPerEm
        elif ext in ("pfa", "pfb", "t1"):
            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "font.pfa"
                path.write_bytes(data)
                font = T1Font(str(path), encoding="latin-1", kind="OTHER" if ext == "pfa" else "PFB")
                font.parse()
            self.glyphs = font.getGlyphSet()
            self.order = list(font.font["CharStrings"].keys())
        else:
            raise ValueError(f"font format {ext}")

    def contours(self, gid: int) -> list:
        name = f"cid{gid:05d}"  # in a CID-keyed font the number PyMuPDF gives is the CID, not the position
        if name not in self.order:
            if gid >= len(self.order) or self.order[-1].startswith("cid"):
                return []
            name = self.order[gid]
        pen = Flat(self.glyphs if hasattr(self.glyphs, "keys") else None)
        self.glyphs[name].draw(pen)
        return [[(x / self.em, y / self.em) for x, y in c] for c in pen.contours if len(c) > 2]
