#!/usr/bin/env python3
"""Write a synthetic song library for the browser end-to-end tests.

Everything is generated at run time: page images are drawn with Pillow and the
scores are a few bars of quarter notes, so no image or score file is ever
committed. Most songs are Clarinet 3 songs; one belongs to 大提琴, to check that
each instrument's library stays apart. To add a read-only song, append one FixtureSong to READ_ONLY_SONGS;
to add a flow that writes, append its name to SCRATCH_FLOWS. The library also gets
a synthetic folders.json (SYNTHETIC_FOLDERS); only the folder flow of the "folders-*"
Playwright projects changes it (see FOLDER_FLOW_PROJECTS).

The optional --summary file lists the songs (id, title, page count) for the
Playwright tests; keep it outside the library so the server never serves it.
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


@dataclass(frozen=True)
class FixtureSong:
    # Song ids look like the server's own: 16 lowercase hexadecimal digits.
    song_id: str
    title: str
    pages: int
    bpm: int
    created_at: str
    systems_per_page: int = 2
    measures_per_system: int = 4
    # Set only on scratch songs: which writing flow owns it and for which
    # Playwright project (see SCRATCH_FLOWS).
    flow: str | None = None
    project: str | None = None
    # Write baseline copies next to the song's files, with the differences in BASELINE_* below.
    baseline: bool = False
    # The instrument whose library the song is in (an id of INSTRUMENTS in backend/server.py).
    instrument: str = "clarinet3"
    dotted_quarters: int = 0  # the tempo as printed, where it is not in plain quarters
    # Write a small 2-page CCITTFaxDecode total-score.pdf for TotalScoreReview E2E checks.
    total_pdf: bool = False


# A slow tempo keeps the playhead on page 1 for the first ~30 seconds, so a
# test that plays briefly and then turns the page always starts from page 1.
READ_ONLY_SONGS = (
    FixtureSong("e2e0000000000003", "Synthetic Etude in Three Pages", pages=3, bpm=60, dotted_quarters=40,
                created_at="2026-01-02T00:00:00+00:00", baseline=True),
    FixtureSong("e2e0000000000001", "Synthetic Etude on One Page", pages=1, bpm=90,
                created_at="2026-01-01T00:00:00+00:00", total_pdf=True),
    # The 大提琴 library's one read-only song, in a folder of its own (SYNTHETIC_FOLDERS).
    FixtureSong("e2e0000000000002", "Synthetic Cello Study on Two Pages", pages=2, bpm=72,
                created_at="2026-01-01T12:00:00+00:00", instrument="cello"),
)

# The songs above are never written to by a test.  A test that changes or
# deletes a song uses a scratch song of its own: one per (flow, project), so the
# Playwright projects can run in parallel against the same server and library.
# SCRATCH_PROJECTS must list every project name in playwright.config.ts
# ("<browser>-<viewport>"); a missing one makes scratchSong() in e2e/fixtures.ts throw.
SCRATCH_PROJECTS = tuple(
    f"{browser}-{viewport}"
    for browser in ("chromium", "webkit")
    for viewport in ("desktop", "ipad-landscape", "ipad-portrait", "phone")
)
SCRATCH_FLOWS = (
    "status-card", "status-player", "delete", "delete-cancel", "hold-still",
    "full-score", "shared-video", "shared-video-cello", "open-status", "open-delete", "open-background",
)
# The flows whose scratch songs are cello songs; the others' are Clarinet 3's.
CELLO_FLOWS = frozenset({"full-score", "shared-video-cello"})

# The folder flow changes folders.json, which the whole library shares, so it runs in
# its own projects ("folders-<browser>-<viewport>", playwright.config.ts), one after
# another; each of them gets a scratch song per flow below.
FOLDER_FLOW_PROJECTS = tuple(f"folders-{project}" for project in SCRATCH_PROJECTS)
FOLDER_FLOWS = ("folder-assign",)


def scratch_songs() -> tuple[FixtureSong, ...]:
    songs = []
    groups = [(flow, SCRATCH_PROJECTS) for flow in SCRATCH_FLOWS]
    groups += [(flow, FOLDER_FLOW_PROJECTS) for flow in FOLDER_FLOWS]
    for flow_number, (flow, projects) in enumerate(groups):
        for project_number, project in enumerate(projects):
            # Ids stay 16 lowercase hex digits: e2e1 + flow + project + zeros.
            songs.append(FixtureSong(
                f"e2e1{flow_number:02x}{project_number:02x}00000000",
                f"Synthetic Scratch Song - {flow} - {project}",
                pages=1, bpm=90, created_at="2026-01-03T00:00:00+00:00",
                flow=flow, project=project,
                instrument="cello" if flow in CELLO_FLOWS else "clarinet3",
            ))
    return tuple(songs)


SONGS = READ_ONLY_SONGS + scratch_songs()


@dataclass(frozen=True)
class FixtureFolder:
    folder_id: str
    name: str
    # Ids of the songs in this folder.
    songs: tuple[str, ...] = ()
    # Only a 大提琴 folder says so: a folder written before instruments has no instrument and is Clarinet 3's.
    instrument: str | None = None


# Synthetic names only. Ten folders: enough for the phone's folder row to scroll and for the
# desktop and iPad rows to wrap. 合奏 A holds the songs the BUG-4 check changes ("hold-still"),
# none of which any test deletes, plus a read-only song; 空資料夾 stays empty.
SYNTHETIC_FOLDERS = (
    FixtureFolder("e2ef000000000001", "合奏 A", (
        "e2e0000000000003",
        *(song.song_id for song in SONGS if song.flow == "hold-still"),
    )),
    FixtureFolder("e2ef000000000002", "獨奏", ("e2e0000000000001",)),
    FixtureFolder("e2ef000000000003", "合奏 B"),
    FixtureFolder("e2ef000000000004", "練習曲"),
    FixtureFolder("e2ef000000000005", "室內樂"),
    FixtureFolder("e2ef000000000006", "小品集"),
    FixtureFolder("e2ef000000000007", "考試曲目"),
    FixtureFolder("e2ef000000000008", "暑期營隊"),
    FixtureFolder("e2ef000000000009", "備用"),
    FixtureFolder("e2ef00000000000a", "空資料夾"),
    FixtureFolder("e2ef00000000000b", "弦樂練習", ("e2e0000000000002",), instrument="cello"),
)


def folders_document() -> dict:
    """library/folders.json as the server writes it (schemaVersion 1)."""
    return {
        "schemaVersion": 1,
        "folders": [
            {"id": folder.folder_id, "name": folder.name, "createdAt": "2026-01-04T00:00:00+00:00",
             **({"instrument": folder.instrument} if folder.instrument else {})}
            for folder in SYNTHETIC_FOLDERS
        ],
        "assignments": {
            song_id: folder.folder_id for folder in SYNTHETIC_FOLDERS for song_id in folder.songs
        },
    }


def youtube_document() -> dict:
    """youtube-library.json as the server writes it: one unpaired video per project for the shared-video flow.

    The videos are listed with their titles already, because adding one asks YouTube for its title.
    """
    videos = {
        f"e2eVideo-{number:02d}": f"Synthetic Video - {project}" for number, project in enumerate(SCRATCH_PROJECTS)
    }
    return {
        "playlist": None,
        "playlistVideoIds": [],
        "standaloneVideoIds": list(videos),
        "videos": {
            video_id: {"videoId": video_id, "title": title, "songId": None, "segments": []}
            for video_id, title in videos.items()
        },
    }


PAGE_WIDTH = 900
PAGE_HEIGHT = 1273
MARGIN_X = 70
FIRST_STAFF_Y = 220
SYSTEM_GAP = 360
LINE_GAP = 14
STEPS = ("C", "D", "E", "F", "G", "A", "B")


def measure_rect(system: int, slot: int, song: FixtureSong) -> tuple[float, float, float, float]:
    """Pixel box (left, top, width, height) of one bar on its page."""
    width = (PAGE_WIDTH - 2 * MARGIN_X) / song.measures_per_system
    top = FIRST_STAFF_Y + system * SYSTEM_GAP - 30
    return MARGIN_X + slot * width, top, width, LINE_GAP * 4 + 60


def draw_page(song: FixtureSong, page_index: int) -> Image.Image:
    image = Image.new("RGB", (PAGE_WIDTH, PAGE_HEIGHT), (255, 255, 255))
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default()
    draw.text((MARGIN_X, 70), f"{song.title} - synthetic test page", fill=(20, 40, 45), font=font)
    draw.text((PAGE_WIDTH - MARGIN_X - 90, PAGE_HEIGHT - 70),
              f"Page {page_index + 1} / {song.pages}", fill=(20, 40, 45), font=font)
    per_page = song.systems_per_page * song.measures_per_system
    for system in range(song.systems_per_page):
        staff_top = FIRST_STAFF_Y + system * SYSTEM_GAP
        for line in range(5):
            y = staff_top + line * LINE_GAP
            draw.line([(MARGIN_X, y), (PAGE_WIDTH - MARGIN_X, y)], fill=(30, 30, 30), width=2)
        for slot in range(song.measures_per_system + 1):
            x = MARGIN_X + slot * (PAGE_WIDTH - 2 * MARGIN_X) / song.measures_per_system
            draw.line([(x, staff_top), (x, staff_top + LINE_GAP * 4)], fill=(20, 20, 20), width=2)
        for slot in range(song.measures_per_system):
            number = page_index * per_page + system * song.measures_per_system + slot + 1
            left, _, width, _ = measure_rect(system, slot, song)
            draw.text((left + 6, staff_top - 22), str(number), fill=(21, 127, 128), font=font)
            for beat in range(4):
                x = left + 25 + beat * (width - 40) / 4
                y = staff_top + ((number + beat) % 5) * LINE_GAP
                draw.ellipse([(x - 7, y - 5), (x + 7, y + 5)], fill=(20, 20, 20))
                draw.line([(x + 6, y), (x + 6, y - 38)], fill=(20, 20, 20), width=2)
    return image


# Per instrument: the part's name, its GM program, its clef (and transposition), and the octave of its notes.
# Clarinet 3 is written a major second above where it sounds; the cello reads bass clef at pitch.
PARTS = {
    "clarinet3": ("Clarinet 3", 72, '<clef><sign>G</sign><line>2</line></clef>'
                  '<transpose><diatonic>-1</diatonic><chromatic>-2</chromatic></transpose>', 4),
    "cello": ("Cello", 43, '<clef><sign>F</sign><line>4</line></clef>', 3),
}


def printed_tempo(song: FixtureSong) -> str:
    if not song.dotted_quarters:
        return ""
    assert song.dotted_quarters * 1.5 == song.bpm
    return ('<direction-type><metronome><beat-unit>quarter</beat-unit><beat-unit-dot/>'
            f'<per-minute>{song.dotted_quarters}</per-minute></metronome></direction-type>')


def music_xml(song: FixtureSong, measures: int, *, renumber: dict[int, int] | None = None,
              raised: frozenset[int] = frozenset()) -> str:
    """`renumber` writes other numbers on some bars; in the `raised` bars the first note is an octave higher."""
    part_name, program, clef, base_octave = PARTS[song.instrument]
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<score-partwise version="3.1">',
        f'<part-list><score-part id="P1"><part-name>{part_name}</part-name>'
        f'<midi-instrument id="P1-I1"><midi-program>{program}</midi-program></midi-instrument>'
        '</score-part></part-list>',
        '<part id="P1">',
    ]
    for number in range(1, measures + 1):
        lines.append(f'<measure number="{(renumber or {}).get(number, number)}" width="200">')
        if number == 1:
            lines.append(
                '<attributes><divisions>1</divisions><key><fifths>0</fifths></key>'
                '<time><beats>4</beats><beat-type>4</beat-type></time>'
                f'{clef}</attributes>'
                f'<direction>{printed_tempo(song)}<sound tempo="{song.bpm}"/></direction>'
            )
        for beat in range(4):
            step = STEPS[(number + beat) % len(STEPS)]
            octave = base_octave + 1 if beat == 0 and number in raised else base_octave
            lines.append(
                f'<note><pitch><step>{step}</step><octave>{octave}</octave></pitch>'
                '<duration>1</duration><voice>1</voice><type>quarter</type></note>'
            )
        lines.append('</measure>')
    lines.append('</part></score-partwise>')
    return "\n".join(lines) + "\n"


def measure_map(song: FixtureSong) -> dict:
    measures = []
    sequence = 0
    for page_index in range(song.pages):
        for system in range(song.systems_per_page):
            for slot in range(song.measures_per_system):
                left, top, width, height = measure_rect(system, slot, song)
                measures.append({
                    "pageIndex": page_index,
                    "sequenceIndex": sequence,
                    "rect": {
                        "x": round(left / PAGE_WIDTH, 6),
                        "y": round(top / PAGE_HEIGHT, 6),
                        "width": round(width / PAGE_WIDTH, 6),
                        "height": round(height / PAGE_HEIGHT, 6),
                    },
                })
                sequence += 1
    return {
        "schemaVersion": 1,
        "source": "synthetic-e2e",
        "pages": [{"pageIndex": index, "width": PAGE_WIDTH, "height": PAGE_HEIGHT} for index in range(song.pages)],
        "measures": measures,
    }


# Developer mode compares a song with baseline copies saved next to its files (measure-map.before.json,
# clarinet3.before.musicxml). The baseline written for a song with `baseline` differs from the song in
# known ways, which e2e/dev-mode.spec.ts checks. Measures are counted from 1.
# MusicXML: bars 5 and 7 have another first note, and the last bar is numbered 25 instead of 24.
BASELINE_RAISED = frozenset({5, 7})
# Measure map: bar 3 sits 2% of the page width further right, bars 10 and 11 1% of the page height lower,
# bar 13 is on page 3, bar 18 shares bar 17's rectangle, and bar 20 moved by less than the tolerance.
BASELINE_SHIFTS = {3: ("x", .02), 10: ("y", .01), 11: ("y", .01), 20: ("x", .001)}
BASELINE_PAGE = {13: 2}
BASELINE_SHARED = {18: 17}


def baseline_files(song: FixtureSong, measures: int) -> tuple[str, dict]:
    xml = music_xml(song, measures, renumber={measures: measures + 1}, raised=BASELINE_RAISED)
    mapping = measure_map(song)
    entries = mapping["measures"]
    for number, (axis, amount) in BASELINE_SHIFTS.items():
        entries[number - 1]["rect"][axis] = round(entries[number - 1]["rect"][axis] + amount, 6)
    for number, page_index in BASELINE_PAGE.items():
        entries[number - 1]["pageIndex"] = page_index
    for number, other in BASELINE_SHARED.items():
        entries[number - 1]["rect"] = dict(entries[other - 1]["rect"])
    return xml, mapping


def write_ccitt_total_pdf(path: Path) -> None:
    """Write a small 2-page PDF with /CCITTFaxDecode monochrome scan images."""
    pages = []
    for page_index in range(2):
        image = Image.new("1", (600, 800), 1)
        draw = ImageDraw.Draw(image)
        top = 120 if page_index == 0 else 280
        for staff in range(2):
            y0 = top + staff * 160
            for line in range(5):
                draw.line([60, y0 + line * 14, 540, y0 + line * 14], fill=0, width=3)
            for bar in range(5):
                x = 60 + bar * 120
                draw.line([x, y0, x, y0 + 56], fill=0, width=3)
            for note in range(4):
                nx = 100 + note * 120
                ny = y0 + 14 * ((note + page_index) % 4)
                draw.ellipse([nx - 10, ny - 7, nx + 10, ny + 7], fill=0)
        pages.append(image)
    pages[0].save(
        path,
        format="PDF",
        save_all=True,
        append_images=pages[1:],
        resolution=100.0,
        compression="group4",
    )


def write_song(library: Path, song: FixtureSong) -> None:
    project = library / song.song_id
    pages_dir = project / "pages"
    pages_dir.mkdir(parents=True)
    images = [draw_page(song, index) for index in range(song.pages)]
    page_urls = []
    for index, image in enumerate(images):
        name = f"page-{index + 1}.png"
        image.save(pages_dir / name, format="PNG")
        page_urls.append(f"pages/{name}")
    images[0].save(project / "clarinet3-original.pdf", format="PDF", save_all=True,
                   append_images=images[1:], resolution=100.0)
    measures = song.pages * song.systems_per_page * song.measures_per_system
    (project / "clarinet3.musicxml").write_text(music_xml(song, measures), encoding="utf-8")
    (project / "measure-map.json").write_text(json.dumps(measure_map(song), indent=2), encoding="utf-8")
    if song.baseline:
        before_xml, before_map = baseline_files(song, measures)
        (project / "clarinet3.before.musicxml").write_text(before_xml, encoding="utf-8")
        (project / "measure-map.before.json").write_text(json.dumps(before_map, indent=2), encoding="utf-8")
    total_pdf_name: str | None = None
    if song.total_pdf:
        total_pdf_name = "total-score.pdf"
        write_ccitt_total_pdf(project / total_pdf_name)
    manifest = {
        "schemaVersion": 1,
        "id": song.song_id,
        "title": song.title,
        # The Clarinet 3 songs keep the wording written before there was a choice of instrument.
        "instrument": "cello" if song.instrument == "cello" else "B-flat Clarinet 3",
        "createdAt": song.created_at,
        "updatedAt": song.created_at,
        "status": "confirmed",
        "practiceStatus": "practicing",
        "partPdf": "clarinet3-original.pdf",
        "sourcePageStart": 1,
        "sourcePageEnd": song.pages,
        "sourcePageCount": song.pages,
        "totalPdf": total_pdf_name,
        "pageUrls": page_urls,
        "musicXml": "clarinet3.musicxml",
        "measureMap": "measure-map.json",
        "hasBackgroundDraft": False,
        "bpm": song.bpm,
        "error": None,
    }
    (project / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("library", type=Path, help="library directory to create (must not exist yet)")
    parser.add_argument("--summary", type=Path, help="write the song list as JSON here")
    args = parser.parse_args()
    library = args.library.resolve()
    if library.exists():
        parser.error(f"refusing to write into an existing directory: {library}")
    youtube_library = library.parent / "youtube-library.json"  # the server keeps it beside the library, not in it
    if youtube_library.exists():
        parser.error(f"refusing to overwrite an existing file: {youtube_library}")
    library.mkdir(parents=True)
    for song in SONGS:
        write_song(library, song)
    (library / "folders.json").write_text(
        json.dumps(folders_document(), ensure_ascii=False, indent=2), encoding="utf-8")
    youtube_library.write_text(json.dumps(youtube_document(), ensure_ascii=False, indent=2), encoding="utf-8")
    if args.summary:
        summary = {
            "songs": [
                {"id": song.song_id, "title": song.title, "pages": song.pages, "instrument": song.instrument,
                 **({"flow": song.flow, "project": song.project} if song.flow else {})}
                for song in SONGS
            ],
            "folders": [
                {"id": folder.folder_id, "name": folder.name, "songs": list(folder.songs),
                 "instrument": folder.instrument or "clarinet3"}
                for folder in SYNTHETIC_FOLDERS
            ],
        }
        args.summary.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(SONGS)} synthetic songs and {len(SYNTHETIC_FOLDERS)} folders to {library}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
