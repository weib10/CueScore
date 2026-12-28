"""The picture on a song's card in the library: the opening staves of its first page.

A whole page shrunk to a card is grey lines. The first few staves are large enough to
recognize a piece by, so this straightens the page, finds its five-line staves and cuts
out the opening, with the staves of every song at the same size.

Needs only Pillow. server.py keeps the result in its cache folder; nothing here touches a file.
"""

from __future__ import annotations

import io

from PIL import Image

# Part of the cached picture's name: raise it when the picture itself changes.
RECIPE = 1

# The picture, measured in staff heights, and its width in pixels.
WIDE, TALL, PIXELS = 25, 17, 1000
# Paper that is not quite white and ink that is not quite black, pulled to the ends.
LEVELS = [0 if v < 60 else 255 if v > 205 else round((v - 60) * 255 / 145) for v in range(256)]
SEARCH_WIDTH = 1200

# Top and bottom line, left and right end, in pixels of the page.
Staff = tuple[float, float, float, float]


def row_ink(image: Image.Image) -> list[int]:
    """How dark each row is on average: 0 is white, 255 is black."""
    return [255 - v for v in image.resize((1, image.height), Image.Resampling.BOX).tobytes()]


def straightened(page: Image.Image) -> Image.Image:
    """The page turned (at most 2.5°) to where its staff lines are sharpest as rows."""
    small = page.resize((700, max(1, round(page.height * 700 / page.width))), Image.Resampling.BOX)

    def sharpness(angle: float) -> int:
        ink = row_ink(small.rotate(angle, Image.Resampling.BILINEAR, fillcolor=255))
        return sum((a - b) ** 2 for a, b in zip(ink, ink[1:]))

    angle = max((n / 10 for n in range(-25, 26)), key=lambda a: (sharpness(a), -abs(a)))
    return page.rotate(angle, Image.Resampling.BICUBIC, fillcolor=255) if angle else page


def find_staves(dark: Image.Image, scale: float, start: float = 0.0, end: float = 1.0, least: float = 0.45) -> list[Staff]:
    """The staves whose lines cover at least `least` of the strip from `start` to `end` of the width.

    `dark` is the page at SEARCH_WIDTH with ink as 255 and paper as 0.
    """
    whole = (start, end) == (0.0, 1.0)
    strip = dark if whole else dark.crop((round(dark.width * start), 0, round(dark.width * end), dark.height))
    covered = strip.resize((1, strip.height), Image.Resampling.BOX).tobytes()
    lines: list[list[int]] = []
    for y, value in enumerate(covered):
        if value <= 255 * least:
            continue
        if lines and y - lines[-1][-1] <= 1:
            lines[-1].append(y)
        else:
            lines.append([y])
    centers = [sum(line) / len(line) for line in lines]
    staves: list[Staff] = []
    at = 0
    while at + 4 < len(centers):
        gaps = [centers[at + n + 1] - centers[at + n] for n in range(4)]
        if max(gaps) - min(gaps) <= 2.5 and 3 < sum(gaps) / 4 < 20:
            left, right = round(dark.width * 0.06), round(dark.width * 0.95)
            if whole:
                middle = round(centers[at + 2])
                box = dark.crop((0, middle, dark.width, middle + 1)).getbbox()
                if box:
                    left, right = box[0], box[2]
            staves.append((centers[at] * scale, centers[at + 4] * scale, left * scale, right * scale))
            at += 5
        else:
            at += 1
    return staves


def page_staves(page: Image.Image) -> list[Staff]:
    """The page's staves from the top, or [] when none are found."""
    scale = page.width / SEARCH_WIDTH
    small = page.resize((SEARCH_WIDTH, max(1, round(page.height / scale))), Image.Resampling.BOX)
    dark = small.point([255 if v < 190 else 0 for v in range(256)])
    # Lines of a poor scan are whole only over a narrow strip.
    looks = [find_staves(dark, scale), *(find_staves(dark, scale, x / 100, x / 100 + 0.12, 0.8) for x in range(20, 80, 6))]
    found = next((look for look in looks if len(look) > 1), None)
    if found is None:
        return max(looks, key=len)
    height = median_height(found)
    # A first staff that is short or faint is missed above; take it from whichever look has it.
    early = [
        staff for look in (*looks, find_staves(dark, scale, least=0.25)) for staff in look
        if staff[0] < found[0][0] - 2 * height and abs(staff[1] - staff[0] - height) < 0.12 * height
    ]
    if early:
        first = min(early)
        found = [(first[0], first[1], found[0][2], found[0][3]), *found]
    return found


def median_height(staves: list[Staff]) -> float:
    return sorted(staff[1] - staff[0] for staff in staves)[len(staves) // 2]


def cut_opening(page: Image.Image) -> Image.Image:
    """The opening staves of a straightened grey page, WIDE by TALL staff heights."""
    staves = page_staves(page)
    height = median_height(staves) if staves else page.width / 32
    first = staves[0][0] if staves else page.height * 0.2
    left = max(0, round(min((staff[2] for staff in staves), default=page.width * 0.06) - height))
    band = Image.new("L", (max(1, round(WIDE * height)), page.height), 255)
    band.paste(page.crop((left, 0, min(page.width, left + band.width), page.height)), (0, 0))

    # Start in a clean gap above the first staff, so a tempo mark is never cut through. A composer's
    # name on the right does not count.
    clear = [ink < 0.35 for ink in row_ink(band.crop((0, 0, max(1, round(0.42 * band.width)), band.height)))]
    top, run = round(first - 1.1 * height), 0
    for y in range(min(round(first), band.height - 1), max(0, round(first - 3.6 * height)), -1):
        run = run + 1 if clear[y] else 0
        if y < first - 0.9 * height and run >= 0.22 * height:
            top = y
            break

    # Systems printed far apart are drawn closer: an empty stretch is at most .55 of a staff.
    result = Image.new("L", (band.width, max(1, round(TALL * height))), 255)
    ink = row_ink(band)
    at, blank, y = 0, 0, max(0, top)
    while y < band.height and at < result.height:
        start = y
        while y < band.height:
            blank = blank + 1 if ink[y] < 0.35 else 0
            if blank > 0.55 * height:
                break
            y += 1
        if y > start:
            result.paste(band.crop((0, start, band.width, y)), (0, at))
            at += y - start
        while y < band.height and ink[y] < 0.35:
            y += 1
    return result


def draw_opening(page_png: bytes) -> bytes:
    """A page picture's opening staves as a grey WebP, PIXELS wide."""
    with Image.open(io.BytesIO(page_png)) as source:
        page = source.convert("L").point(LEVELS)
    edge = round(page.width * 0.012)  # the dark rim a scanner leaves
    page = straightened(page.crop((edge, edge, page.width - edge, page.height - edge)))
    opening = cut_opening(page).resize((PIXELS, round(PIXELS * TALL / WIDE)), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    opening.save(out, "WEBP", quality=68)
    return out.getvalue()
