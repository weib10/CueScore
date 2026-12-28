#!/usr/bin/env python3
"""The picture on a song's card: what song_opening.py cuts out of a page, and how the server keeps and serves it.

The pages are drawn here: five-line staves with note heads, nothing from a real score.
"""

from __future__ import annotations

import hashlib
import http.client
import io
import json
import os
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image, ImageDraw

import song_opening
import test_folders
from test_folders import SONG_A, SONG_B

server = test_folders.server

PAGE = (1240, 1754)
GAP = 10  # between two staff lines, so a staff is 40 high


def draw_page(tops: list[int], *, left: int = 100, first_left: int | None = None, angle: float = 0, title: bool = True) -> Image.Image:
    page = Image.new("L", PAGE, 255)
    draw = ImageDraw.Draw(page)
    if title:
        draw.rectangle((480, 90, 760, 130), fill=0)
    for number, top in enumerate(tops):
        start = first_left if number == 0 and first_left is not None else left
        for line in range(5):
            draw.line((start, top + line * GAP, 1140, top + line * GAP), fill=0, width=2)
        for x in range(start + 80, 1120, 70):
            draw.ellipse((x, top + 15, x + 13, top + 25), fill=0)
    return page.rotate(angle, Image.Resampling.BICUBIC, fillcolor=255) if angle else page


def png(page: Image.Image) -> bytes:
    out = io.BytesIO()
    page.save(out, "PNG")
    return out.getvalue()


def staff_tops(picture: Image.Image) -> list[float]:
    """Where the staves of a finished picture begin, by the module's own search."""
    page = picture.convert("L")
    return [staff[0] for staff in song_opening.page_staves(page)]


class DrawnOpeningTests(unittest.TestCase):
    def opening(self, page: Image.Image) -> Image.Image:
        with Image.open(io.BytesIO(song_opening.draw_opening(png(page)))) as picture:
            self.assertEqual(picture.format, "WEBP")
            return picture.convert("L")

    def test_it_starts_at_the_first_staff_and_leaves_the_title_out(self) -> None:
        picture = self.opening(draw_page([300, 420, 540, 660, 780]))
        self.assertEqual(picture.size, (1000, 680))
        tops = staff_tops(picture)
        self.assertGreaterEqual(len(tops), 3)
        # A staff is 1/25 of the width: 40 pixels. The first one comes right after a small gap.
        self.assertLess(tops[0], 80)
        self.assertGreater(min(picture.crop((0, 0, 1000, 12)).tobytes()), 200, "nothing is cut through at the top")

    def test_staves_are_the_same_size_whatever_the_page_was(self) -> None:
        small = draw_page([300, 420, 540, 660])
        large = small.resize((PAGE[0] * 2, PAGE[1] * 2), Image.Resampling.LANCZOS)
        heights = [song_opening.median_height(song_opening.page_staves(self.opening(page))) for page in (small, large)]
        self.assertAlmostEqual(heights[0], 40, delta=2)
        self.assertAlmostEqual(heights[1], 40, delta=2)

    def test_a_page_scanned_askew_is_straightened(self) -> None:
        picture = self.opening(draw_page([300, 420, 540, 660, 780], angle=1.4))
        self.assertGreaterEqual(len(song_opening.find_staves(
            picture.resize((1200, 816)).point([255 if v < 190 else 0 for v in range(256)]), 1, 0, .9, .6)), 3)

    def test_an_indented_first_staff_is_kept(self) -> None:
        # Too short to count as a staff across the whole page; the page's second staff is not the opening.
        page = draw_page([300, 460, 620, 780, 940], first_left=760)
        self.assertAlmostEqual(song_opening.page_staves(page)[0][0], 300, delta=3)

    def test_wide_gaps_between_staves_are_drawn_closer(self) -> None:
        tops = staff_tops(self.opening(draw_page([300, 640, 980, 1320])))
        self.assertGreaterEqual(len(tops), 4)
        self.assertLess(tops[1] - tops[0], 100)

    def test_a_page_without_staves_still_gives_a_picture(self) -> None:
        for page in (Image.new("L", PAGE, 255), Image.new("RGB", (40, 60), "white"), draw_page([], title=True)):
            self.assertEqual(self.opening(page).size, (1000, 680))


class ServedOpeningTests(test_folders.FoldersTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.openings = self.root / "cache" / "song-openings"
        for target, value in (("OPENINGS", self.openings), ("UNDRAWABLE_OPENINGS", set())):
            patcher = mock.patch.object(server, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def give_page(self, song_id: str, content: bytes | None = None) -> Path:
        project = self.library / song_id
        page = project / "pages" / "page-1.png"
        page.parent.mkdir(exist_ok=True)
        page.write_bytes(content if content is not None else png(draw_page([300, 420, 540])))
        manifest = json.loads((project / "manifest.json").read_text(encoding="utf-8"))
        manifest["pageUrls"] = ["pages/page-1.png"]
        (project / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        return page

    def urls(self) -> dict[str, str | None]:
        return {song["id"]: song["openingUrl"] for song in self.request("GET", "/api/songs")[1]["songs"]}

    def fetch(self, path: str, method: str = "GET") -> tuple[int, dict[str, str], bytes]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            connection.request(method, path)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def library_files(self) -> dict[str, str]:
        return {path.relative_to(self.library).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
                for path in self.library.rglob("*") if path.is_file()}

    def test_a_song_with_a_page_has_a_picture_and_the_library_is_not_touched(self) -> None:
        self.give_page(SONG_A)
        before = self.library_files()
        urls = self.urls()
        self.assertIsNone(urls[SONG_B], "no page, no picture")
        status, headers, body = self.fetch(urls[SONG_A])
        self.assertEqual((status, headers["Content-Type"]), (200, "image/webp"))
        self.assertIn("immutable", headers["Cache-Control"])
        with Image.open(io.BytesIO(body)) as picture:
            self.assertEqual(picture.size, (1000, 680))
        self.assertEqual(self.library_files(), before)
        self.assertEqual([path.suffix for path in self.openings.iterdir()], [".webp"])
        self.assertEqual(self.fetch(urls[SONG_A], "HEAD")[2], b"")

    def test_it_is_drawn_once(self) -> None:
        self.give_page(SONG_A)
        url = self.urls()[SONG_A]
        with mock.patch.object(song_opening, "draw_opening", wraps=song_opening.draw_opening) as draw:
            first, second = self.fetch(url)[2], self.fetch(url)[2]
        self.assertEqual(first, second)
        self.assertEqual(draw.call_count, 1)

    def test_a_changed_page_gets_a_new_url_and_the_old_picture_goes(self) -> None:
        page = self.give_page(SONG_A)
        old = self.urls()[SONG_A]
        self.fetch(old)
        self.give_page(SONG_A, png(draw_page([500, 620, 740])))
        os.utime(page, ns=(1, 1))
        new = self.urls()[SONG_A]
        self.assertNotEqual(old, new)
        self.assertEqual(self.fetch(new)[0], 200)
        self.assertEqual(len(list(self.openings.iterdir())), 1)
        # An open browser may still ask with the old version: it gets today's picture, but not for good.
        status, headers, _ = self.fetch(old)
        self.assertEqual((status, headers["Cache-Control"]), (200, "private, no-cache"))

    def test_a_page_that_cannot_be_drawn_is_a_404_and_is_not_tried_again(self) -> None:
        self.give_page(SONG_A, b"not a picture")
        url = self.urls()[SONG_A]
        with mock.patch.object(song_opening, "draw_opening", wraps=song_opening.draw_opening) as draw:
            self.assertEqual(self.fetch(url)[0], 404)
            self.assertEqual(self.fetch(url)[0], 404)
        self.assertEqual(draw.call_count, 1)

    def test_without_pillow_the_library_still_lists_its_songs(self) -> None:
        self.give_page(SONG_A)
        with mock.patch.dict("sys.modules", {"song_opening": None}):
            self.assertIsNone(self.urls()[SONG_A])
            self.assertEqual(self.fetch(f"/api/songs/{SONG_A}/opening")[0], 404)

    def test_nothing_outside_a_song_is_served(self) -> None:
        self.give_page(SONG_A)
        outside = self.root / "outside.png"
        outside.write_bytes(png(draw_page([300, 420])))
        manifest_path = self.library / SONG_A / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["pageUrls"] = ["../../outside.png"]
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        self.assertIsNone(self.urls()[SONG_A])
        for name in (SONG_A, "%2e%2e", "..%2F..", "nobody", ".deleting-x"):
            self.assertEqual(self.fetch(f"/api/songs/{name}/opening")[0], 404, name)

    def test_a_deleted_song_leaves_no_picture(self) -> None:
        self.give_page(SONG_A)
        self.give_page(SONG_B)
        for url in self.urls().values():
            if url:
                self.fetch(url)
        self.assertEqual(self.post(f"/api/songs/{SONG_A}/delete")[0], 200)
        self.assertEqual([path.name.split("-")[0] for path in self.openings.iterdir()], [SONG_B])

    def test_starting_up_draws_what_is_missing_and_drops_what_is_gone(self) -> None:
        self.give_page(SONG_A)
        self.give_page(SONG_B, b"not a picture")
        self.openings.mkdir(parents=True)
        (self.openings / "cccccccccccccccc-000000000000.webp").write_bytes(b"old")
        server.draw_missing_openings()
        self.assertEqual([path.name.split("-")[0] for path in self.openings.iterdir()], [SONG_A])


if __name__ == "__main__":
    unittest.main()
