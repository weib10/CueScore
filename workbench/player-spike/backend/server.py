#!/usr/bin/env python3
"""Local CueScore server.

Serves the iPad UI, stores a shared song library, renders score pages, and
creates a reviewable MusicXML draft with the locally installed homr.

homr reads one rendered page at a time and produces notably better pitch and
rhythm than Audiveris on these parts, but it writes no tempo and restarts the
measure numbering on every page, so ``run_homr`` stitches the pages together
and derives the measure rectangles from homr's own staff boxes.
Private-network devices pair once before reading or changing the library;
connections verified by the local Tailscale daemon do not need pairing.
"""

from __future__ import annotations

import cgi
import concurrent.futures
import contextlib
import functools
import glob
import gzip
import hashlib
import hmac
import html
import io
import ipaddress
import itertools
import json
import math
import mimetypes
import os
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from datetime import datetime, timezone
from email.message import Message
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, NamedTuple
from xml.etree import ElementTree as ET


APP_NAME = "CueScore"
APP_HTTP_AGENT = f"{APP_NAME}/1.0"
ROOT = Path(os.environ.get("CLARINET_ROOT", str(Path(__file__).resolve().parent))).resolve()
SITE = ROOT / "public-site"
LIBRARY = ROOT / "library"
# A deleted song's folder is first renamed to this reserved name, then emptied.
# Song folders never start with a dot, so these are never songs.
DELETED_SONG_FOLDER = re.compile(r"\.deleting-.+-[0-9a-f]{32}")
SONG_IN_USE_MESSAGE = "這首曲目的檔案正在使用中（可能有裝置正在開啟它），請稍後再刪除"
SONG_YOUTUBE_SAVE_FAILED_MESSAGE = "無法更新這首曲目的 YouTube 配對，曲目沒有刪除，請稍後再試"
BUILD_INFO_FILE = ROOT / "build-info.json"
OPENINGS = ROOT / "cache" / "song-openings"
PRACTICE_STATUSES = ("practicing", "todo", "archived")
DEFAULT_PRACTICE_STATUS = "todo"
SONG_STATUSES = ("queued", "rendering", "recognizing", "review", "confirmed", "cancelled", "error")
COMPLETED_STATUS_TEXT = "辨識完成"
HOST = os.environ.get("CLARINET_HOST", "0.0.0.0")
PORT = int(os.environ.get("CLARINET_PORT", "3000"))
MAX_UPLOAD = 250 * 1024 * 1024
MAX_MUSICXML_UPLOAD = 50 * 1024 * 1024
MAX_HOMR_PAGE_SECONDS = 10 * 60
MAX_HOMR_START_SECONDS = 20
MAX_PDF_READER_SECONDS = 2 * 60
ATOMIC_WRITE_LOCK = threading.RLock()
HOMR_PREFLIGHT_LOCK = threading.Lock()
PROCESSING_JOBS_LOCK = threading.Lock()
PROCESSING_JOBS: dict[str, "ProcessingJob"] = {}
JOB_STOP_WAIT_SECONDS = 10
# Serialize complete read/modify/write operations, not just file replacement.
MANIFEST_LOCK = threading.RLock()
YOUTUBE_LOCK = threading.RLock()
RECOGNITION_SLOT = threading.Semaphore(1)
YOUTUBE_LIBRARY_FILE = ROOT / "youtube-library.json"
YOUTUBE_LIBRARY_FILE_NAME = "YouTube 設定檔"
MAX_JSON_UPLOAD = 256 * 1024
YOUTUBE_VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
YOUTUBE_PLAYLIST_ID = re.compile(r"^[A-Za-z0-9_-]{10,100}$")
ACCESS_TOKEN_FILE = ROOT / "access-control.json"
ACCESS_TOKEN_FILE_NAME = "裝置配對設定檔"
ACCESS_COOKIE_NAME = "clarinet_session"
PAIRING_CODE = f"{secrets.randbelow(1_000_000):06d}"
PAIRING_WINDOW_SECONDS = 5 * 60
MAX_PAIRING_FAILURES = 5
ACCESS_TOKEN_LOCK = threading.Lock()
PAIRING_FAILURES_LOCK = threading.Lock()
PAIRING_FAILURES: dict[str, list[float]] = {}
_ACCESS_TOKEN: str | None = None
TAILSCALE_NETWORKS = (ipaddress.ip_network("100.64.0.0/10"), ipaddress.ip_network("fd7a:115c:a1e0::/48"))
TAILSCALE_CLI_CANDIDATES = (str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Tailscale" / "tailscale.exe"),)


# ---------------------------------------------------------------------------
# Instruments: the part a song is practised on, keyed by the id that a song's
# manifest, a folder in folders.json and the import form store.  The player
# keeps the same table in site/app/instruments.ts; test_instruments.py fails
# when the two lose step.  A song's files keep their names for every
# instrument (clarinet3-original.pdf, clarinet3.musicxml, clarinet3-homr/):
# tools outside this repository read them by name.
# ---------------------------------------------------------------------------
class Instrument(NamedTuple):
    label: str
    # Finds this part among a full score's parts (name, abbreviation and instrument name, lower case)...
    part_patterns: tuple[re.Pattern[str], ...]
    # ...unless one of these matches as well.
    not_part_patterns: tuple[re.Pattern[str], ...] = ()


INSTRUMENTS: dict[str, Instrument] = {
    "clarinet3": Instrument("Clarinet 3", (
        re.compile(r"(?:3rd|third|3)\s*(?:b[♭b]\s*)?(?:cl(?:arinet)?|klarinette)"),
        re.compile(r"(?:cl(?:arinet)?|klarinette)\s*(?:in\s*b[♭b]\s*)?(?:3rd|third|3)"),
        re.compile(r"單簧管\s*(?:第\s*)?3"),
    )),
    "cello": Instrument("大提琴", (
        re.compile(r"cell[oi]|violoncell|\bvc\b|\bvcl\b|\bvlc\b|大提琴"),
    ), (
        # 低音大提琴 is the double bass.
        re.compile(r"double\s*bass|contra\s*bass|kontrabass|contrebasse|contrabbass|低音大提琴|低音提琴"),
    )),
}
DEFAULT_INSTRUMENT = "clarinet3"


def parse_instrument(value: Any) -> str:
    """The instrument a stored value names: missing, unknown and the old "B-flat Clarinet 3" text are Clarinet 3."""
    return value if isinstance(value, str) and value in INSTRUMENTS else DEFAULT_INSTRUMENT


def requested_instrument(value: Any) -> str:
    """The instrument a client asked for: none means Clarinet 3, an unknown one is refused."""
    if value is None or value == "":
        return DEFAULT_INSTRUMENT
    if isinstance(value, str) and value in INSTRUMENTS:
        return value
    raise ValueError("不支援這個聲部")


def song_instrument_id(manifest: dict[str, Any]) -> str:
    return parse_instrument(manifest.get("instrument"))


HAN_CHARACTER = re.compile(r"[㐀-鿿]")


def with_part(template: str, instrument_id: str) -> str:
    """A Chinese sentence naming the part at each "{part}".

    A Latin name is set off from Chinese characters by a space, the way the UI
    writes such names: "正在辨識{part}音符…" reads 「正在辨識 Clarinet 3 音符…」
    and 「正在辨識大提琴音符…」.
    """
    label = INSTRUMENTS[instrument_id].label
    pieces = template.split("{part}")
    text = pieces[0]
    for piece in pieces[1:]:
        before = " " if text and HAN_CHARACTER.match(text[-1]) and label[0].isascii() else ""
        after = " " if piece and HAN_CHARACTER.match(piece[0]) and label[-1].isascii() else ""
        text += before + label + after + piece
    return text


def likely_own_part(parts: list[dict[str, Any]], instrument_id: str) -> str | None:
    """The full-score part that is the song's own part, so the background never doubles it.

    Only a single match counts: with "Cello 1" and "Cello 2" either may be the
    player's, so the song asks which one instead of guessing.
    """
    instrument = INSTRUMENTS[instrument_id]
    matches = []
    for part in parts:
        value = " ".join(str(part.get(key) or "") for key in ("name", "abbreviation", "instrumentName")).lower()
        if (
            any(pattern.search(value) for pattern in instrument.part_patterns)
            and not any(pattern.search(value) for pattern in instrument.not_part_patterns)
        ):
            matches.append(str(part["id"]))
    return matches[0] if len(matches) == 1 else None


class ProcessingCancelled(RuntimeError):
    pass


class ProcessingJob:
    def __init__(self, song_id: str) -> None:
        self.song_id = song_id
        self.cancelled = threading.Event()
        self.thread: threading.Thread | None = None
        self._process: subprocess.Popen[str] | None = None
        self._lock = threading.Lock()

    def attach_process(self, process: subprocess.Popen[str]) -> None:
        with self._lock:
            self._process = process
            should_stop = self.cancelled.is_set()
        if should_stop and process.poll() is None:
            process.terminate()

    def detach_process(self, process: subprocess.Popen[str]) -> None:
        with self._lock:
            if self._process is process:
                self._process = None

    def cancel(self) -> None:
        self.cancelled.set()
        with self._lock:
            process = self._process
        if process is not None and process.poll() is None:
            process.terminate()


def ensure_shared_output_mode(path: Path) -> None:
    """Accept already-shared generated files owned by another PC account."""
    try:
        os.chmod(path, 0o664)
    except PermissionError:
        if path.stat().st_mode & 0o664 != 0o664:
            raise


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def app_version() -> str:
    try:
        value = json.loads(BUILD_INFO_FILE.read_text(encoding="utf-8"))
        version = str(value.get("version") or "").strip()
        return version[:100] or "unknown"
    except (OSError, json.JSONDecodeError, AttributeError):
        return "unknown"


def app_commit() -> str | None:
    """The source commit the running build was made from ("abc1234" or "abc1234+dirty"), if it recorded one."""
    try:
        value = json.loads(BUILD_INFO_FILE.read_text(encoding="utf-8"))
        commit = str(value.get("commit") or "").strip()
        return commit[:64] or None
    except (OSError, json.JSONDecodeError, AttributeError):
        return None


def write_to_disk(path: Path, content: bytes) -> None:
    """Write a file and wait until the disk has it.

    Renaming a file that is still only in memory can leave an empty one behind after a power cut.
    """
    with path.open("wb") as file:
        file.write(content)
        file.flush()
        os.fsync(file.fileno())


def atomic_json(path: Path, value: dict[str, Any]) -> None:
    with ATOMIC_WRITE_LOCK:
        _atomic_json_once(path, value)


def _atomic_json_once(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # This server handles API requests concurrently.  A predictable
    # ``.tmp`` name lets two requests replace or remove one another's file.
    # A sibling with a unique name keeps each JSON replacement atomic.
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        # The platform's own line endings, as write_text gave these files.
        text = json.dumps(value, ensure_ascii=False, indent=2).replace("\n", os.linesep)
        write_to_disk(temporary, text.encode("utf-8"))
        replace_when_unread(temporary, path)
        os.chmod(path, 0o664)
    finally:
        temporary.unlink(missing_ok=True)


def replace_when_unread(temporary: Path, path: Path) -> None:
    """Put `temporary` in `path`'s place, waiting up to about a second while another request reads it.

    Windows refuses to replace a file that is open, and every open library page
    rereads these files every few seconds.
    """
    deadline = time.monotonic() + 1
    while True:
        try:
            temporary.replace(path)
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(.005)


class StoredFileError(ValueError):
    """A stored JSON file is there but could not be read, so what it holds is unknown.

    ``locked``: it could not even be opened (another program holds it, say) and may be perfectly fine.
    Otherwise its contents are damaged.
    """

    def __init__(self, what: str, *, locked: bool) -> None:
        super().__init__(
            f"{what}暫時讀不到（可能有別的程式正在使用它），請稍後再試"
            if locked else f"{what}損壞，沒有修改任何資料"
        )
        self.locked = locked


READ_WAIT_SECONDS = .25


def read_json_object(path: Path, what: str, *, wait: float = READ_WAIT_SECONDS) -> dict[str, Any]:
    """The JSON object stored in `path`; `what` names the file in messages for people.

    FileNotFoundError means that nothing is stored yet.  Every other failure is a StoredFileError, so a
    caller cannot take a file it failed to read for an empty one and then save over it.  One that is held
    open is tried again for up to `wait` seconds.
    """
    deadline = time.monotonic() + wait
    while True:
        try:
            # utf-8-sig: Notepad and PowerShell can put a byte order mark in front.
            value = json.loads(path.read_text(encoding="utf-8-sig"))
        except FileNotFoundError:
            raise
        except PermissionError as error:
            # Windows also answers this in the instant another request replaces the file.
            if time.monotonic() >= deadline:
                raise StoredFileError(what, locked=True) from error
            time.sleep(.005)
            continue
        except OSError as error:
            raise StoredFileError(what, locked=True) from error
        except (ValueError, RecursionError) as error:  # not UTF-8, or not JSON
            raise StoredFileError(what, locked=False) from error
        if not isinstance(value, dict):
            raise StoredFileError(what, locked=False)
        return value


def set_aside(path: Path, what: str) -> None:
    """Rename a damaged file, if there is one, to a free "<name>.broken-<time>", so that nothing overwrites it."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    try:
        for attempt in itertools.count():
            target = path.with_name(f"{path.name}.broken-{stamp}" + (f"-{attempt}" if attempt else ""))
            if not target.exists():
                path.rename(target)
                print(f"{path.name} is damaged: kept as {target.name}", flush=True)
                return
    except FileNotFoundError:
        return
    except OSError as error:
        raise StoredFileError(what, locked=True) from error


def empty_youtube_library() -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "playlist": None,
        "playlistVideoIds": [],
        "standaloneVideoIds": [],
        "videos": {},
    }


def video_song_ids(video: dict[str, Any]) -> list[str]:
    """The songs a video is paired with, at most one per instrument.

    "songId" is the first of them, and the one the video's segments belong to; "otherSongIds"
    holds the rest, so a build from before instruments still reads the first pairing.
    """
    others = video.get("otherSongIds")
    values = [video.get("songId"), *(others if isinstance(others, list) else [])]
    return list(dict.fromkeys(value.strip() for value in values if isinstance(value, str) and value.strip()))


def set_video_song_ids(video: dict[str, Any], song_ids: list[str]) -> None:
    """Pair the video with these songs. Segments are timed against the first song, so they go when it does."""
    previous = video_song_ids(video)
    if previous and song_ids[:1] != previous[:1]:
        video["segments"] = []
    video["songId"] = song_ids[0] if song_ids else None
    video["otherSongIds"] = song_ids[1:]
    video["updatedAt"] = now_iso()


def valid_video_id(value: Any) -> str | None:
    text = str(value or "").strip()
    return text if YOUTUBE_VIDEO_ID.fullmatch(text) else None


def is_youtube_auto_mix(playlist_id: str) -> bool:
    """Return whether YouTube generated the playlist as a dynamic radio/mix.

    IDs beginning with RD are account-dependent, can change order, and may ask
    an embedded player to sign in even while the surrounding browser is signed
    in.  They are therefore not stable practice-room playlists.
    """
    return playlist_id.startswith("RD")


def normalize_youtube_library(value: Any) -> dict[str, Any]:
    result = empty_youtube_library()
    if not isinstance(value, dict):
        return result
    auto_mix = False
    playlist = value.get("playlist")
    if isinstance(playlist, dict):
        playlist_id = str(playlist.get("playlistId") or "").strip()
        if YOUTUBE_PLAYLIST_ID.fullmatch(playlist_id):
            auto_mix = is_youtube_auto_mix(playlist_id)
            if not auto_mix:
                result["playlist"] = {
                    "playlistId": playlist_id,
                    "url": f"https://www.youtube.com/playlist?list={playlist_id}",
                }
    for key in ("playlistVideoIds", "standaloneVideoIds"):
        items = value.get(key)
        if isinstance(items, list):
            result[key] = list(dict.fromkeys(filter(None, (valid_video_id(item) for item in items))))[:500]
    videos = value.get("videos")
    if isinstance(videos, dict):
        for raw_id, raw_video in videos.items():
            video_id = valid_video_id(raw_id)
            if not video_id or not isinstance(raw_video, dict):
                continue
            stored_song_id = str(raw_video.get("songId") or "").strip() or None
            song_ids = [item for item in video_song_ids(raw_video) if song_has_manifest(item)]
            song_id = song_ids[0] if song_ids else None
            title = " ".join(str(raw_video.get("title") or "").split())[:160]
            segments: list[dict[str, Any]] = []
            raw_segments = raw_video.get("segments")
            if stored_song_id and song_id != stored_song_id:
                raw_segments = None  # they were timed against the song that is gone
            if isinstance(raw_segments, list):
                for segment in raw_segments[:100]:
                    if not isinstance(segment, dict):
                        continue
                    try:
                        start = float(segment.get("startSeconds"))
                        end = float(segment.get("endSeconds"))
                    except (TypeError, ValueError, OverflowError):
                        continue
                    segment_id = str(segment.get("id") or "").strip()
                    score_start = str(segment.get("scoreStartOccurrenceId") or "").strip()
                    score_end = str(segment.get("scoreEndOccurrenceId") or "").strip()
                    if not segment_id or not score_start or not score_end or not 0 <= start < end < math.inf:
                        continue
                    segments.append({
                        "id": segment_id[:80],
                        "name": (" ".join(str(segment.get("name") or "練習片段").split()) or "練習片段")[:80],
                        "startSeconds": round(start, 3),
                        "endSeconds": round(end, 3),
                        "scoreStartOccurrenceId": score_start[:100],
                        "scoreEndOccurrenceId": score_end[:100],
                        "confirmed": bool(segment.get("confirmed", True)),
                        "updatedAt": str(segment.get("updatedAt") or now_iso()),
                    })
            result["videos"][video_id] = {
                "videoId": video_id,
                "songId": song_id,
                "otherSongIds": song_ids[1:],
                "title": title,
                # Some videos are private, removed, or otherwise cannot be
                # looked up through YouTube's public title endpoint.  Keep
                # that outcome so clients can explain it without showing an
                # opaque video ID or repeating the failed request forever.
                "titleUnavailable": bool(raw_video.get("titleUnavailable")) and not bool(title),
                "segments": segments,
                "updatedAt": str(raw_video.get("updatedAt") or now_iso()),
            }
    if auto_mix:
        # Migrate previously saved RD… mixes to ordinary videos.  This keeps
        # every pairing and segment while avoiding an embed-only sign-in gate.
        result["standaloneVideoIds"] = list(dict.fromkeys([
            *result["standaloneVideoIds"],
            *result["playlistVideoIds"],
            *result["videos"].keys(),
        ]))[:500]
        result["playlistVideoIds"] = []
    return result


YOUTUBE_LIBRARY_DAMAGED_MESSAGE = (
    "YouTube 設定檔損壞，讀不到影片和配對；"
    "下次修改 YouTube 設定時，會先把損壞的舊檔另存備份再重新建立。"
)


def load_youtube_library() -> dict[str, Any]:
    """The stored settings, empty when nothing is stored yet.  A StoredFileError when they cannot be read."""
    try:
        stored = read_json_object(YOUTUBE_LIBRARY_FILE, YOUTUBE_LIBRARY_FILE_NAME)
    except FileNotFoundError:
        return empty_youtube_library()
    if not isinstance(stored.get("videos", {}), dict):
        raise StoredFileError(YOUTUBE_LIBRARY_FILE_NAME, locked=False)
    return normalize_youtube_library(stored)


def youtube_library_to_change() -> dict[str, Any]:
    """What a change starts from: empty when the file is damaged, because saving sets that file aside."""
    try:
        return load_youtube_library()
    except StoredFileError as error:
        if error.locked:
            raise
        return empty_youtube_library()


def save_youtube_library(value: dict[str, Any]) -> dict[str, Any]:
    normalized = normalize_youtube_library(value)
    try:
        load_youtube_library()
    except StoredFileError as error:
        if error.locked:
            raise
        set_aside(YOUTUBE_LIBRARY_FILE, YOUTUBE_LIBRARY_FILE_NAME)
    atomic_json(YOUTUBE_LIBRARY_FILE, normalized)
    return normalized


def youtube_library_fields(new_link: str = "") -> dict[str, Any]:
    """The settings as a response gives them, after adding `new_link` if there is one.

    When that fails they are null, not an empty library, and the reason goes with them.
    """
    try:
        return {"youtubeLibrary": configure_youtube_url(new_link) if new_link else load_youtube_library()}
    except StoredFileError as error:
        message = str(error) if error.locked else YOUTUBE_LIBRARY_DAMAGED_MESSAGE
    except OSError:
        message = f"{YOUTUBE_LIBRARY_FILE_NAME}暫時無法寫入（可能有別的程式正在使用它），請稍後再試"
    return {"youtubeLibrary": None, "youtubeLibraryError": message}


# ---------------------------------------------------------------------------
# Library folders: library/folders.json (schemaVersion 1)
#
# {"schemaVersion": 1,
#  "folders": [{"id", "name", "createdAt", "instrument"}],   # array order is display order
#  "assignments": {songId: folderId}}         # one folder per song
#
# Each instrument has its own folders: a folder without "instrument" is a
# Clarinet 3 folder, and a song only goes into a folder of its own instrument.
#
# Nothing here touches a song's manifest.json.  FOLDERS_LOCK serializes every
# read-modify-write; it is never held together with MANIFEST_LOCK or
# YOUTUBE_LOCK (no nesting), so lock-order deadlocks cannot happen.
# ---------------------------------------------------------------------------
FOLDERS_LOCK = threading.RLock()
FOLDER_ID_PATTERN = re.compile(r"^[0-9a-f]{16}$")
MAX_FOLDERS = 50
MAX_FOLDER_NAME_LENGTH = 40
FOLDERS_FILE_NAME = "資料夾設定檔"
FOLDERS_BROKEN_MESSAGE = (
    "資料夾設定檔損壞，目前先把所有曲目顯示為未分類；"
    "下次修改資料夾時，會先把損壞的舊檔另存備份再重新建立。"
)


class FolderError(Exception):
    def __init__(self, message: str, status: int = HTTPStatus.BAD_REQUEST) -> None:
        super().__init__(message)
        self.status = int(status)


def folders_file() -> Path:
    return LIBRARY / "folders.json"


def is_song_folder_name(name: Any) -> bool:
    """Whether a library entry may be a song: never ".", "..", a path, or a reserved dot-name."""
    return isinstance(name, str) and bool(name) and not name.startswith(".") and not any(
        ch in name for ch in "/\\\x00"
    )


def song_has_manifest(song_id: Any) -> bool:
    if not is_song_folder_name(song_id):
        return False
    try:
        return (LIBRARY / song_id / "manifest.json").is_file()
    except (OSError, ValueError):
        return False


def parse_folders_value(value: Any) -> dict[str, Any] | None:
    """Return the raw (unfiltered) state, or None when the structure is wrong."""
    if not isinstance(value, dict):
        return None
    version = value.get("schemaVersion")
    if isinstance(version, bool) or version != 1:
        return None
    raw_folders, raw_assignments = value.get("folders"), value.get("assignments")
    if not isinstance(raw_folders, list) or not isinstance(raw_assignments, dict):
        return None
    folders: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_folders:
        if not isinstance(item, dict):
            return None
        folder_id, name, created_at = item.get("id"), item.get("name"), item.get("createdAt")
        if (
            not isinstance(folder_id, str) or not FOLDER_ID_PATTERN.fullmatch(folder_id) or folder_id in seen
            or not isinstance(name, str) or not name.strip() or not isinstance(created_at, str)
        ):
            return None
        seen.add(folder_id)
        folders.append({
            "id": folder_id, "name": name, "createdAt": created_at,
            "instrument": parse_instrument(item.get("instrument")),
        })
    assignments: dict[str, str] = {}
    for song_id, folder_id in raw_assignments.items():
        if not isinstance(folder_id, str):
            return None
        assignments[song_id] = folder_id
    return {"folders": folders, "assignments": assignments}


def read_folders_raw() -> tuple[dict[str, Any], bool]:
    """Read folders.json as stored.  The flag is True when it is damaged.

    A file that cannot be read right now may be fine, so that is a StoredFileError instead.
    """
    empty: dict[str, Any] = {"folders": [], "assignments": {}}
    try:
        parsed = parse_folders_value(read_json_object(folders_file(), FOLDERS_FILE_NAME))
    except FileNotFoundError:
        return empty, False
    except StoredFileError as error:
        if error.locked:
            raise
        return empty, True
    return (empty, True) if parsed is None else (parsed, False)


def live_folders_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Drop assignments that point at a missing song or a missing folder."""
    folder_ids = {folder["id"] for folder in raw["folders"]}
    return {
        "folders": [dict(folder) for folder in raw["folders"]],
        "assignments": {
            song_id: folder_id for song_id, folder_id in raw["assignments"].items()
            if folder_id in folder_ids and song_has_manifest(song_id)
        },
    }


def load_folders() -> tuple[dict[str, Any] | None, str | None]:
    """The filtered folders object for clients, plus a message when the file cannot be read.

    None stands for a file that cannot be read right now: its folders are unknown, not gone.
    """
    with FOLDERS_LOCK:
        try:
            raw, broken = read_folders_raw()
        except StoredFileError as error:
            return None, str(error)
        return live_folders_state(raw), (FOLDERS_BROKEN_MESSAGE if broken else None)


def quarantine_broken_folders_file() -> None:
    try:
        set_aside(folders_file(), FOLDERS_FILE_NAME)
    except StoredFileError as error:
        raise FolderError("無法保存損壞的資料夾設定檔，沒有修改任何資料", HTTPStatus.INTERNAL_SERVER_ERROR) from error


def mutate_folders(change: Any, *, only_if_changed: bool = False) -> dict[str, Any]:
    """Read, apply ``change(state)``, and write back under FOLDERS_LOCK.

    A broken file is renamed aside (never overwritten) right before the write.
    With ``only_if_changed`` nothing is written unless the stored file would
    actually differ (a broken file reads as empty, so it is left alone, and so
    is one that cannot be read right now), so internal clean-ups never create
    or move files needlessly.
    """
    with FOLDERS_LOCK:
        try:
            raw, broken = read_folders_raw()
        except StoredFileError:
            if only_if_changed:
                return {"folders": [], "assignments": {}}
            raise
        state = live_folders_state(raw)
        change(state)
        if only_if_changed and state == raw:
            return state
        if broken:
            quarantine_broken_folders_file()
        atomic_json(folders_file(), {"schemaVersion": 1, **state})
        return state


def folders_public(state: dict[str, Any]) -> dict[str, Any]:
    return {"folders": state["folders"], "assignments": state["assignments"]}


def clean_folder_name(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise FolderError("請輸入資料夾名稱")
    name = value.strip()
    if len(name) > MAX_FOLDER_NAME_LENGTH:
        raise FolderError(f"資料夾名稱最多 {MAX_FOLDER_NAME_LENGTH} 個字")
    if any(unicodedata.category(char) == "Cc" for char in name):
        raise FolderError("資料夾名稱不能包含控制字元")
    # NFKD folds fullwidth / small-form lookalikes (＜＞﹤﹥) onto ASCII < >,
    # and also decomposes '<' / '>' plus U+0338 and precomposed U+226E / U+226F,
    # while leaving ordinary punctuation such as &, quotes, and 《》 unchanged.
    decomposed = unicodedata.normalize("NFKD", name)
    if "<" in decomposed or ">" in decomposed:
        raise FolderError("資料夾名稱不能包含 < 或 >")
    return name


def folder_name_key(name: str) -> str:
    return unicodedata.normalize("NFKC", name).casefold()


def find_folder(state: dict[str, Any], folder_id: Any) -> dict[str, Any]:
    for folder in state["folders"]:
        if folder["id"] == folder_id:
            return folder
    raise FolderError("找不到資料夾", HTTPStatus.NOT_FOUND)


def find_folder_for(state: dict[str, Any], folder_id: Any, instrument_id: str) -> dict[str, Any]:
    """The folder, which must be one of the instrument's own."""
    folder = find_folder(state, folder_id)
    if folder["instrument"] != instrument_id:
        raise FolderError(
            f"「{folder['name']}」"
            + with_part("是{part}的資料夾，", folder["instrument"])
            + with_part("不能放{part}的曲目", instrument_id)
        )
    return folder


def ensure_folder_name_is_free(
    state: dict[str, Any], name: str, instrument_id: str, except_id: str | None = None,
) -> None:
    """Names are unique among one instrument's folders; another instrument may use the same name."""
    key = folder_name_key(name)
    for folder in state["folders"]:
        if (
            folder["id"] != except_id
            and folder["instrument"] == instrument_id
            and folder_name_key(folder["name"]) == key
        ):
            raise FolderError("已經有同名的資料夾")


def ensure_folder_accepts(folder_id: str, instrument_id: str) -> None:
    with FOLDERS_LOCK:
        raw, _ = read_folders_raw()
    find_folder_for(raw, folder_id, instrument_id)


def instrument_of_song(song_id: str) -> str:
    """The instrument in a song's manifest.

    Read under MANIFEST_LOCK, because on Windows an open manifest makes a save or a delete of the
    song fail; so never call this while holding FOLDERS_LOCK.  A manifest that cannot be read is
    an error rather than Clarinet 3: guessing would put the song in the wrong library.
    """
    project = LIBRARY / song_id
    try:
        with MANIFEST_LOCK:
            manifest = load_manifest(project)
    except (OSError, ValueError) as error:
        if isinstance(error, StoredFileError) and not error.locked:
            # It may be another song than the one being changed: the one a video is paired with, say.
            raise ValueError(f"有一首曲目的資料檔損壞，沒有修改任何資料：{name_of_unlisted_song(project)}") from error
        raise ValueError("讀不到這首歌的資料，請稍後再試") from error
    return song_instrument_id(manifest)


def create_folder(name: Any, instrument: Any = None) -> dict[str, Any]:
    cleaned = clean_folder_name(name)
    instrument_id = requested_instrument(instrument)

    def change(state: dict[str, Any]) -> None:
        if len(state["folders"]) >= MAX_FOLDERS:
            raise FolderError(f"資料夾最多 {MAX_FOLDERS} 個")
        ensure_folder_name_is_free(state, cleaned, instrument_id)
        taken = {folder["id"] for folder in state["folders"]}
        folder_id = secrets.token_hex(8)
        while folder_id in taken:
            folder_id = secrets.token_hex(8)
        state["folders"].append({
            "id": folder_id, "name": cleaned, "createdAt": now_iso(), "instrument": instrument_id,
        })

    return folders_public(mutate_folders(change))


def rename_folder(folder_id: str, name: Any) -> dict[str, Any]:
    cleaned = clean_folder_name(name)

    def change(state: dict[str, Any]) -> None:
        folder = find_folder(state, folder_id)
        ensure_folder_name_is_free(state, cleaned, folder["instrument"], except_id=folder_id)
        folder["name"] = cleaned

    return folders_public(mutate_folders(change))


def delete_folder(folder_id: str) -> dict[str, Any]:
    """Remove the folder and its assignments; the songs themselves are never touched."""
    def change(state: dict[str, Any]) -> None:
        find_folder(state, folder_id)
        state["folders"] = [folder for folder in state["folders"] if folder["id"] != folder_id]
        state["assignments"] = {
            song_id: assigned for song_id, assigned in state["assignments"].items() if assigned != folder_id
        }

    return folders_public(mutate_folders(change))


def reorder_folders(ids: Any, instrument: Any = None) -> dict[str, Any]:
    """Reorder one instrument's folders; the other instruments' folders keep their places in the file."""
    if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
        raise FolderError("請提供完整的資料夾順序")
    instrument_id = requested_instrument(instrument)

    def change(state: dict[str, Any]) -> None:
        by_id = {folder["id"]: folder for folder in state["folders"] if folder["instrument"] == instrument_id}
        if len(ids) != len(by_id) or set(ids) != set(by_id):
            raise FolderError("資料夾順序必須剛好包含目前所有的資料夾")
        in_new_order = iter([by_id[folder_id] for folder_id in ids])
        state["folders"] = [
            next(in_new_order) if folder["instrument"] == instrument_id else folder
            for folder in state["folders"]
        ]

    return folders_public(mutate_folders(change))


def set_song_folder(song_id: str, body: dict[str, Any]) -> dict[str, Any]:
    if "folderId" not in body:
        raise FolderError("請指定資料夾，或用 null 移到未分類")
    folder_id = body["folderId"]
    if folder_id is not None and not isinstance(folder_id, str):
        raise FolderError("資料夾代碼格式不正確")
    if not song_has_manifest(song_id):
        raise FolderError("找不到曲目", HTTPStatus.NOT_FOUND)
    # A song never changes its instrument, so it can be read before FOLDERS_LOCK is taken.
    instrument_id = None if folder_id is None else instrument_of_song(song_id)

    def change(state: dict[str, Any]) -> None:
        if not song_has_manifest(song_id):
            raise FolderError("找不到曲目", HTTPStatus.NOT_FOUND)
        if instrument_id is None:
            state["assignments"].pop(song_id, None)
        else:
            find_folder_for(state, folder_id, instrument_id)
            state["assignments"][song_id] = folder_id

    return folders_public(mutate_folders(change))


def clear_song_folder(song_id: str) -> None:
    """Forget a deleted song's assignment so a re-import of the same PDF cannot inherit it."""
    mutate_folders(lambda state: state["assignments"].pop(song_id, None), only_if_changed=True)


def assign_imported_song(song_id: str, folder_id: str | None, instrument_id: str, *, song_is_new: bool) -> None:
    """Apply an import's optional folderId.

    A new project always starts from a clean slate (the id is a PDF hash, so an
    old assignment could otherwise come back); an existing one only moves when
    a folder was explicitly sent.
    """
    if folder_id is None and not song_is_new:
        return

    def change(state: dict[str, Any]) -> None:
        if folder_id is None:
            state["assignments"].pop(song_id, None)
        else:
            find_folder_for(state, folder_id, instrument_id)
            state["assignments"][song_id] = folder_id

    mutate_folders(change, only_if_changed=folder_id is None)


def run_folders_action(action: str, body: dict[str, Any]) -> dict[str, Any]:
    parts = action.split("/")
    if parts == ["create"]:
        return create_folder(body.get("name"), body.get("instrument"))
    if parts == ["reorder"]:
        return reorder_folders(body.get("ids"), body.get("instrument"))
    if len(parts) == 2 and parts[1] == "rename":
        return rename_folder(parts[0], body.get("name"))
    if len(parts) == 2 and parts[1] == "delete":
        return delete_folder(parts[0])
    raise FolderError("未知操作", HTTPStatus.NOT_FOUND)


def parse_youtube_url(value: str) -> dict[str, str | None]:
    raw = value.strip()
    if not raw:
        raise ValueError("請貼上 YouTube 影片或播放清單連結")
    try:
        parsed = urllib.parse.urlparse(raw if "://" in raw else f"https://{raw}")
        host = (parsed.hostname or "").lower()
    except ValueError:
        raise ValueError("目前只接受 YouTube 影片或播放清單連結") from None
    if host.startswith("www."):
        host = host[4:]
    if host not in {"youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}:
        raise ValueError("目前只接受 YouTube 影片或播放清單連結")
    query = urllib.parse.parse_qs(parsed.query)
    playlist_id = str(query.get("list", [""])[0]).strip()
    video_id = str(query.get("v", [""])[0]).strip()
    path_parts = [part for part in parsed.path.split("/") if part]
    if host == "youtu.be" and path_parts:
        video_id = path_parts[0]
    elif path_parts and path_parts[0] in {"embed", "shorts", "live"} and len(path_parts) > 1:
        video_id = path_parts[1]
    if playlist_id:
        if not YOUTUBE_PLAYLIST_ID.fullmatch(playlist_id):
            raise ValueError("YouTube 播放清單代碼格式不正確")
        selected = valid_video_id(video_id)
        if is_youtube_auto_mix(playlist_id):
            if selected:
                return {"kind": "video", "playlistId": None, "videoId": selected}
            raise ValueError("YouTube 自動合輯會隨帳號變動；請貼單支影片或自己建立的播放清單連結")
        return {"kind": "playlist", "playlistId": playlist_id, "videoId": selected}
    selected = valid_video_id(video_id)
    if not selected:
        raise ValueError("找不到有效的 YouTube 影片代碼")
    return {"kind": "video", "playlistId": None, "videoId": selected}


def ensure_youtube_video(library: dict[str, Any], video_id: str) -> dict[str, Any]:
    videos = library.setdefault("videos", {})
    video = videos.get(video_id)
    if not isinstance(video, dict):
        video = {
            "videoId": video_id,
            "songId": None,
            "otherSongIds": [],
            "title": "",
            "titleUnavailable": False,
            "segments": [],
            "updatedAt": now_iso(),
        }
        videos[video_id] = video
    return video


def synchronized(lock):
    def decorate(function):
        @functools.wraps(function)
        def invoke(*args, **kwargs):
            with lock:
                return function(*args, **kwargs)
        return invoke
    return decorate


@synchronized(YOUTUBE_LOCK)
def configure_youtube_url(url: str, song_id: str | None = None) -> dict[str, Any]:
    """Store a YouTube source without guessing which score it belongs to.

    ``song_id`` remains accepted while older browser tabs are open, but is
    intentionally ignored.  A source link only makes a video available; the
    person must explicitly confirm the video-to-score pairing later.
    """
    del song_id
    source = parse_youtube_url(url)
    library = youtube_library_to_change()
    if source["kind"] == "playlist":
        playlist_id = str(source["playlistId"])
        library["playlist"] = {
            "playlistId": playlist_id,
            "url": f"https://www.youtube.com/playlist?list={playlist_id}",
        }
        # Video IDs are specific to the previous playlist.  Leave any saved
        # pairings intact in ``videos`` but do not present stale, unpaired
        # choices while the new list is loading.
        library["playlistVideoIds"] = []
    video_id = source.get("videoId")
    if video_id:
        ensure_youtube_video(library, video_id)
        if source["kind"] == "video" and video_id not in library["standaloneVideoIds"]:
            library["standaloneVideoIds"].append(video_id)
    return save_youtube_library(library)


def sync_youtube_playlist(
    library: dict[str, Any],
    raw_video_ids: Any,
    raw_titles: Any = None,
) -> None:
    """Persist the IDs returned by the embedded player and its current title."""
    if not library.get("playlist"):
        raise ValueError("尚未設定 YouTube 播放清單")
    if not isinstance(raw_video_ids, list):
        raise ValueError("播放清單內容格式不正確")
    video_ids = list(dict.fromkeys(filter(None, (valid_video_id(item) for item in raw_video_ids))))[:500]
    if not video_ids:
        raise ValueError("播放清單裡找不到可用影片")
    titles = raw_titles if isinstance(raw_titles, dict) else {}
    library["playlistVideoIds"] = video_ids
    for video_id in video_ids:
        video = ensure_youtube_video(library, video_id)
        title = " ".join(str(titles.get(video_id) or "").split())[:160]
        if title:
            video["title"] = title
            video["titleUnavailable"] = False
        video["updatedAt"] = now_iso()


def _fetch_youtube_oembed_status(video_id: str) -> tuple[str, bool]:
    """Fetch one public video title; return (title, permanent_unavailable)."""
    url = "https://www.youtube.com/oembed?" + urllib.parse.urlencode({
        "url": f"https://www.youtube.com/watch?v={video_id}",
        "format": "json",
    })
    request = urllib.request.Request(url, headers={"User-Agent": APP_HTTP_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=6) as response:
            value = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        return "", error.code in (401, 403, 404)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return "", False
    if not isinstance(value, dict):
        return "", False
    return " ".join(str(value.get("title") or "").split())[:160], False


def fetch_youtube_oembed_title(video_id: str) -> str:
    """Fetch one public video title without needing a YouTube Data API key."""
    title, _ = _fetch_youtube_oembed_status(video_id)
    return title


_DEFAULT_OEMBED_FETCH = fetch_youtube_oembed_title


def resolve_youtube_titles(
    library: dict[str, Any],
    *,
    fetch_title: Any = None,
) -> int:
    """Populate missing video labels concurrently, keeping existing names."""
    lookup = fetch_youtube_oembed_title if fetch_title is None else fetch_title
    use_status_lookup = lookup is _DEFAULT_OEMBED_FETCH
    video_ids: list[str] = []
    seen: set[str] = set()
    for key in ("playlistVideoIds", "standaloneVideoIds"):
        raw_ids = library.get(key)
        if not isinstance(raw_ids, list):
            continue
        for raw_id in raw_ids:
            video_id = valid_video_id(raw_id)
            if not video_id or video_id in seen:
                continue
            seen.add(video_id)
            video = ensure_youtube_video(library, video_id)
            if not str(video.get("title") or "").strip() and not bool(video.get("titleUnavailable")):
                video_ids.append(video_id)
    if not video_ids:
        return 0

    def resolve_one(video_id: str) -> tuple[str, str, bool]:
        try:
            if use_status_lookup:
                title, permanent_unavailable = _fetch_youtube_oembed_status(video_id)
                return video_id, title, permanent_unavailable
            title = " ".join(str(lookup(video_id) or "").split())[:160]
            return video_id, title, not bool(title)
        except Exception:
            return video_id, "", False

    resolved = 0
    # Bounded concurrency avoids holding the UI for a long serial sequence
    # while respecting YouTube's public endpoint.
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(video_ids))) as executor:
        for video_id, title, permanent_unavailable in executor.map(resolve_one, video_ids):
            video = ensure_youtube_video(library, video_id)
            if not title:
                if permanent_unavailable:
                    video["titleUnavailable"] = True
                    video["updatedAt"] = now_iso()
                continue
            video["title"] = title
            video["titleUnavailable"] = False
            video["updatedAt"] = now_iso()
            resolved += 1
    return resolved


def bind_youtube_video(
    library: dict[str, Any],
    video_id: str,
    song_id: str,
    title: str = "",
    *,
    replace_existing: bool = False,
) -> bool:
    """Attach one explicitly chosen video to a score.

    A playlist is only a source: its individual videos must be chosen by a
    person.  Each instrument's library is separate, so a recording can be paired
    with one song of each.  Moving it to another song of the same instrument
    needs confirmation (and invalidates score occurrence IDs, so the segments
    timed against the old song are dropped).
    """
    video = ensure_youtube_video(library, video_id)
    song_ids = video_song_ids(video)
    replacing = False
    if song_id not in song_ids:
        instrument_id = instrument_of_song(song_id)
        kept = [item for item in song_ids if instrument_of_song(item) != instrument_id]
        replacing = len(kept) < len(song_ids)
        if replacing and not replace_existing:
            raise ValueError("這支影片已配對另一首樂譜；請確認後才可更換")
        # The first song stays first: the segments are its own.
        song_ids = [*kept, song_id] if kept[:1] == song_ids[:1] else [song_id, *kept]
    set_video_song_ids(video, song_ids)
    clean_title = " ".join(title.split())[:160]
    if clean_title:
        video["title"] = clean_title
    video["updatedAt"] = now_iso()
    if video_id not in library["playlistVideoIds"] and video_id not in library["standaloneVideoIds"]:
        library["standaloneVideoIds"].append(video_id)
    return replacing


def unbind_youtube_video(
    library: dict[str, Any],
    video_id: str,
    song_id: str | None = None,
) -> bool:
    """Clear one song's pairing with a known YouTube video, or every pairing when no song is given."""
    videos = library.get("videos")
    if not isinstance(videos, dict) or video_id not in videos or not isinstance(videos[video_id], dict):
        raise KeyError(video_id)
    video = videos[video_id]
    song_ids = video_song_ids(video)
    if song_id and song_ids and song_id not in song_ids:
        raise ValueError("這支影片已配對到其他樂譜，請重新整理後再操作")
    changed = bool(song_ids or video.get("segments"))
    set_video_song_ids(video, [item for item in song_ids if song_id and item != song_id])
    if not video["songId"]:
        video["segments"] = []
    return changed


def load_manifest(project: Path, *, wait: float = READ_WAIT_SECONDS) -> dict[str, Any]:
    return read_json_object(project / "manifest.json", "這首曲目的資料檔", wait=wait)


def normalize_practice_status(value: Any) -> str:
    return value if isinstance(value, str) and value in PRACTICE_STATUSES else DEFAULT_PRACTICE_STATUS


def _nullable_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _normalize_bpm(value: Any) -> int | float:
    if not isinstance(value, bool) and isinstance(value, (int, float)):
        if math.isfinite(value) and value > 0:
            return value
    elif isinstance(value, str):
        try:
            parsed = float(value.strip())
            if math.isfinite(parsed) and parsed > 0:
                return int(parsed) if parsed.is_integer() else parsed
        except ValueError:
            pass
    return 76


def normalize_manifest(project: Path, raw: Any) -> dict[str, Any]:
    """Return a read-only normalized song manifest without mutating disk files."""
    manifest: dict[str, Any] = dict(raw) if isinstance(raw, dict) else {}
    for key in (
        "totalPdf",
        "totalMusicXml",
        "musicXml",
        "measureMap",
        "error",
        "backgroundStatus",
    ):
        manifest[key] = _nullable_str(manifest.get(key))
    manifest["instrument"] = parse_instrument(manifest.get("instrument"))
    # Before songs had an instrument this was clarinetPartId; a stored partId wins, even a null one.
    manifest["partId"] = _nullable_str(manifest["partId"] if "partId" in manifest else manifest.get("clarinetPartId"))
    manifest.pop("clarinetPartId", None)

    manifest["id"] = project.name
    raw_title = manifest.get("title")
    title = raw_title.strip() if isinstance(raw_title, str) else ""
    manifest["title"] = title or project.name

    raw_created = manifest.get("createdAt")
    manifest["createdAt"] = raw_created.strip() if isinstance(raw_created, str) else ""

    music_xml = manifest["musicXml"]
    raw_status = manifest.get("status")
    if isinstance(raw_status, str) and raw_status in SONG_STATUSES:
        status = raw_status
    else:
        status = "review" if music_xml else "error"
    manifest["status"] = status
    manifest["practiceStatus"] = normalize_practice_status(manifest.get("practiceStatus"))
    manifest["bpm"] = _normalize_bpm(manifest.get("bpm"))

    part_pdf = _nullable_str(manifest.get("partPdf")) or _nullable_str(manifest.get("pdf"))
    if not part_pdf:
        if (project / "clarinet3-original.pdf").is_file():
            part_pdf = "clarinet3-original.pdf"
        else:
            total_pdf = manifest["totalPdf"]
            part_pdf = next(
                (
                    candidate.name
                    for candidate in sorted(project.glob("*.pdf"))
                    if candidate.is_file() and candidate.name != total_pdf
                ),
                "",
            )
    manifest["partPdf"] = part_pdf

    raw_pages = manifest.get("pageUrls")
    page_urls = (
        [item.strip() for item in raw_pages if isinstance(item, str) and item.strip()]
        if isinstance(raw_pages, list)
        else []
    )
    if not page_urls:
        disk_pages = ordered_page_files(project / "pages")
        if disk_pages:
            page_urls = [f"pages/{path.name}" for path in disk_pages]
    manifest["pageUrls"] = page_urls

    raw_parts = manifest.get("detectedParts")
    manifest["detectedParts"] = (
        [dict(part) for part in raw_parts if isinstance(part, dict)]
        if isinstance(raw_parts, list)
        else []
    )

    manifest["hasBackgroundDraft"] = bool(manifest.get("hasBackgroundDraft", False))
    manifest["backgroundProcessing"] = bool(manifest.get("backgroundProcessing", False))
    manifest["backgroundNeedsSource"] = bool(manifest.get("backgroundNeedsSource", False))
    manifest["legacyBackgroundEnabled"] = bool(manifest["totalMusicXml"])

    raw_status_text = manifest.get("statusText")
    status_text = raw_status_text.strip() if isinstance(raw_status_text, str) else ""
    if status == "recognizing":
        manifest["statusText"] = recognition_status_text(project, manifest)
    elif status in {"review", "confirmed"}:
        # Legacy manifests may carry obsolete MuseScore/confirmation messages
        # or claim approval after edits; normalize the displayed text on read
        # without rewriting the stored library file.
        manifest["statusText"] = COMPLETED_STATUS_TEXT
    elif status_text:
        manifest["statusText"] = status_text
    elif status == "queued":
        manifest["statusText"] = "等待本機處理…"
    elif status == "rendering":
        manifest["statusText"] = "正在準備原始譜面…"
    elif status == "cancelled":
        manifest["statusText"] = "辨識已取消，可重新辨識或刪除"
    else:
        manifest["statusText"] = manifest["error"] or "處理失敗"
    return manifest


@synchronized(MANIFEST_LOCK)
def save_manifest(project: Path, **updates: Any) -> dict[str, Any]:
    manifest = load_manifest(project)
    manifest.update(updates)
    manifest["updatedAt"] = now_iso()
    atomic_json(project / "manifest.json", manifest)
    return manifest


@synchronized(MANIFEST_LOCK)
def update_practice_status(project: Path, practice_status: str) -> dict[str, Any]:
    if practice_status not in PRACTICE_STATUSES:
        raise ValueError("不支援的練習狀態")
    return save_manifest(project, practiceStatus=practice_status)


# 「這小節怪怪的」: one line per press in library/reports.jsonl, for whoever maintains the scores.
REPORTS_LOCK = threading.Lock()
MAX_REPORTED_MEASURES = 100
# What the player says besides the bar numbers; kept as it came. Numbers can start again within one PDF, so the
# player's own ids say which bar "5" is.
REPORT_DETAILS = ("measureIds", "pass", "playing", "led", "bpm", "partVolume", "backgroundVolume")


def reported_measures(value: Any) -> list[int]:
    if (
        not isinstance(value, list)
        or not 0 < len(value) <= MAX_REPORTED_MEASURES
        or any(type(number) is not int or number < 0 for number in value)
    ):
        raise ValueError("看不出是哪幾小節")
    return value


def add_report(project: Path, body: dict[str, Any]) -> dict[str, Any]:
    measures = reported_measures(body.get("measures"))
    with MANIFEST_LOCK:
        title = normalize_manifest(project, load_manifest(project))["title"]
    report = {
        "at": now_iso(),
        "songId": project.name,
        "title": title,
        "measures": measures,
        **{name: body[name] for name in REPORT_DETAILS if name in body},
        "appVersion": app_version(),
        "appCommit": app_commit(),
    }
    line = json.dumps(report, ensure_ascii=False) + "\n"
    with REPORTS_LOCK, (LIBRARY / "reports.jsonl").open("ab") as file:
        file.write(line.encode("utf-8"))
        file.flush()
        os.fsync(file.fileno())
    return report


def local_ipv4_addresses() -> list[str]:
    """Query current non-loopback IPv4 addresses dynamically, preferring primary route."""
    candidates: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("8.8.8.8", 80))
            candidates.append(probe.getsockname()[0])
    except OSError:
        pass
    try:
        candidates.extend(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    ordered: list[str] = []
    seen: set[str] = set()
    for address in candidates:
        parsed = _client_ip(address)
        if (
            not isinstance(parsed, ipaddress.IPv4Address)
            or parsed.is_loopback
            or parsed.is_link_local
            or parsed.is_unspecified
            or parsed.is_multicast
        ):
            continue
        text = str(parsed)
        if text not in seen:
            seen.add(text)
            ordered.append(text)
    return ordered


def ipad_access_url(port: int | None = None) -> str | None:
    resolved_port = PORT if port is None else port
    addresses = local_ipv4_addresses()
    if not addresses:
        return None
    return f"http://{addresses[0]}:{resolved_port}/"


_LOCAL_ADDRESSES_CACHE: tuple[float, set[str]] | None = None
_LOCAL_ADDRESSES_LOCK = threading.Lock()
_LOCAL_ADDRESSES_TTL_SECONDS = 15.0


def local_addresses() -> set[str]:
    global _LOCAL_ADDRESSES_CACHE
    now = time.monotonic()
    with _LOCAL_ADDRESSES_LOCK:
        if _LOCAL_ADDRESSES_CACHE is not None and now - _LOCAL_ADDRESSES_CACHE[0] < _LOCAL_ADDRESSES_TTL_SECONDS:
            return set(_LOCAL_ADDRESSES_CACHE[1])
    result = {"127.0.0.1", "::1"}
    try:
        result.update(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("8.8.8.8", 80))
            result.add(probe.getsockname()[0])
    except OSError:
        pass
    with _LOCAL_ADDRESSES_LOCK:
        _LOCAL_ADDRESSES_CACHE = (now, set(result))
    return result


def _client_ip(address: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        parsed = ipaddress.ip_address(address)
        if isinstance(parsed, ipaddress.IPv6Address) and parsed.ipv4_mapped:
            return parsed.ipv4_mapped
        return parsed
    except ValueError:
        return None


def is_this_host_client(address: str) -> bool:
    parsed = _client_ip(address)
    return bool(parsed and parsed.is_loopback) or address in local_addresses()


def is_tailscale_address(address: str) -> bool:
    parsed = _client_ip(address)
    return bool(parsed and any(parsed in network for network in TAILSCALE_NETWORKS))


def tailscale_json(*arguments: str) -> dict[str, Any]:
    """Query the local daemon via its CLI; never read credentials ourselves.

    Missing, stopped, inaccessible, or incompatible clients fail closed. Do not
    log the response (which includes identity information) or CLI diagnostics.
    """
    executable = next((path for path in TAILSCALE_CLI_CANDIDATES if os.access(path, os.X_OK)), None)
    if not executable:
        return {}
    command = [executable]
    try:
        result = subprocess.run(
            [*command, *arguments], capture_output=True, text=True,
            timeout=2, check=True,
        )
        value = json.loads(result.stdout)
        return value if isinstance(value, dict) else {}
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}


def verified_tailscale_hosts(client_address: str, local_address: str) -> frozenset[str]:
    """Verify both socket endpoints, returning only this node's exact hosts.

    A CGNAT/ULA source alone is not authentication. The accepted socket must
    target this PC's active Tailscale IP, and WhoIs must resolve the source to
    an unexpired node of this tailnet holding that exact host address. This is for
    direct tailnet connections, not Serve/Funnel or other reverse proxies.
    Tailnet ACLs/grants control which peers can reach the listening port.
    """
    if not is_tailscale_address(client_address) or not is_tailscale_address(local_address):
        return frozenset()
    client_ip = _client_ip(client_address)
    local_ip = _client_ip(local_address)
    status = tailscale_json("status", "--json", "--peers=false")
    own_node = status.get("Self")
    own_addresses = status.get("TailscaleIPs")
    if (
        status.get("BackendState") != "Running"
        or not isinstance(own_node, dict) or own_node.get("Expired", False) is not False
        or not isinstance(own_addresses, list)
    ):
        return frozenset()
    own_ips = {_client_ip(address) for address in own_addresses if isinstance(address, str)}
    if local_ip not in own_ips:
        return frozenset()

    identity = tailscale_json("whois", "--json", str(client_ip))
    node = identity.get("Node")
    # WhoIs answers only for nodes in this PC's current netmap, which the
    # coordination server builds from the tailnet's approved, unexpired
    # devices; an address outside it replies "peer not found" and fails closed.
    # MachineAuthorized is serialized for our own node but omitted for peers,
    # so its absence is the ordinary reply and only an explicit false means the
    # tailnet owner has withheld approval.
    if (
        not isinstance(node, dict) or node.get("MachineAuthorized", True) is not True
        or node.get("Expired", False) is not False
        or not isinstance(node.get("Addresses"), list)
    ):
        return frozenset()
    try:
        addresses = [ipaddress.ip_network(address) for address in node["Addresses"]]
    except (TypeError, ValueError):
        return frozenset()
    if not any(network.num_addresses == 1 and client_ip == network.network_address for network in addresses):
        return frozenset()
    hosts = {str(address) for address in own_ips if address is not None}
    dns_name = own_node.get("DNSName")
    if isinstance(dns_name, str) and dns_name.rstrip(".").lower().endswith(".ts.net"):
        hosts.add(dns_name.rstrip(".").lower())
    return frozenset(hosts)


def is_private_network_client(address: str) -> bool:
    parsed = _client_ip(address)
    if parsed is None:
        return False
    return is_this_host_client(address) or (
        not is_tailscale_address(address) and (parsed.is_private or parsed.is_link_local)
    )


def _parse_host_header(host_header: str | None) -> tuple[str, int | None] | None:
    """Parse an HTTP Host header into (lowercase host without trailing dot, port)."""
    if not isinstance(host_header, str):
        return None
    stripped = host_header.strip()
    if not stripped or any(ch.isspace() for ch in stripped):
        return None
    try:
        parsed = urllib.parse.urlsplit(f"//{stripped}")
        port = parsed.port
    except ValueError:
        return None
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        return None
    return parsed.hostname.rstrip(".").lower(), port


def _local_mdns_hostname() -> str | None:
    try:
        name = socket.gethostname().strip().rstrip(".").lower()
    except OSError:
        return None
    if not name:
        return None
    return name if name.endswith(".local") else f"{name}.local"


def request_host_is_private(
    host_header: str | None,
    tailscale_hosts: frozenset[str] = frozenset(),
    *,
    client_address: str | None = None,
    local_address: str | None = None,
    local_port: int | None = None,
) -> bool:
    """Reject public/DNS-rebinding and mismatched-endpoint Host headers."""

    parsed_header = _parse_host_header(host_header)
    if parsed_header is None:
        return False
    lowered, host_port = parsed_header
    host_ip = _client_ip(lowered)

    if client_address is None and local_address is None:
        if lowered in tailscale_hosts:
            return True
        if lowered == "localhost" or lowered.endswith(".local"):
            return True
        if host_ip and is_tailscale_address(str(host_ip)):
            return str(host_ip) in tailscale_hosts
        return bool(host_ip and (host_ip.is_loopback or host_ip.is_private or host_ip.is_link_local))

    client_ip = _client_ip(client_address or "")
    local_ip = _client_ip(local_address or "")
    if client_ip is None or local_ip is None:
        return False
    client_text = str(client_ip)
    local_text = str(local_ip)

    if is_tailscale_address(client_text) or is_tailscale_address(local_text):
        if not tailscale_hosts:
            return False
        if (
            local_port is not None
            and not client_ip.is_loopback
            and (host_port if host_port is not None else 80) != local_port
        ):
            return False
        target = str(host_ip) if host_ip is not None else lowered
        return target in tailscale_hosts

    if local_ip.is_loopback:
        if not client_ip.is_loopback:
            return False
        return lowered == "localhost" or bool(host_ip and host_ip.is_loopback)

    if not (local_ip.is_private or local_ip.is_link_local):
        return False
    if not (is_this_host_client(client_text) or is_private_network_client(client_text)):
        return False
    if (
        local_port is not None
        and not is_this_host_client(client_text)
        and (host_port if host_port is not None else 80) != local_port
    ):
        return False
    if host_ip is not None:
        return host_ip == local_ip
    mdns = _local_mdns_hostname()
    return bool(mdns and lowered == mdns)


def request_origin_is_safe(
    origin: str | None,
    host_header: str | None,
    tailscale_hosts: frozenset[str] = frozenset(),
    *,
    client_address: str | None = None,
    local_address: str | None = None,
    local_port: int | None = None,
) -> bool:
    """Allow native clients or a browser posting back to the exact local host."""

    if not request_host_is_private(
        host_header,
        tailscale_hosts,
        client_address=client_address,
        local_address=local_address,
        local_port=local_port,
    ):
        return False
    if not origin:
        return True
    try:
        parsed = urllib.parse.urlsplit(origin)
    except ValueError:
        return False
    return (
        parsed.scheme in {"http", "https"}
        and parsed.netloc.lower() == str(host_header).strip().lower()
        and parsed.path in {"", "/"}
        and not parsed.query
        and not parsed.fragment
    )


def library_access_token() -> str:
    """Load or create the long-lived token used by paired home devices.

    A new token makes every device pair again, so one is made only when none is stored or the stored one is
    damaged (that file is kept).  A file that cannot be read right now is a StoredFileError, and the next
    request tries again.
    """

    global _ACCESS_TOKEN
    with ACCESS_TOKEN_LOCK:
        if _ACCESS_TOKEN:
            return _ACCESS_TOKEN
        try:
            token = str(read_json_object(ACCESS_TOKEN_FILE, ACCESS_TOKEN_FILE_NAME).get("token") or "")
            if len(token) >= 32:
                try:
                    os.chmod(ACCESS_TOKEN_FILE, 0o660)
                except OSError:
                    pass
                _ACCESS_TOKEN = token
                return token
        except FileNotFoundError:
            pass
        except StoredFileError as error:
            if error.locked:
                raise
        set_aside(ACCESS_TOKEN_FILE, ACCESS_TOKEN_FILE_NAME)
        token = secrets.token_urlsafe(32)
        atomic_json(ACCESS_TOKEN_FILE, {"schemaVersion": 1, "token": token})
        os.chmod(ACCESS_TOKEN_FILE, 0o660)
        _ACCESS_TOKEN = token
        return token


def cookie_access_token(cookie_header: str | None) -> str | None:
    if not cookie_header:
        return None
    try:
        cookies = SimpleCookie()
        cookies.load(cookie_header)
        morsel = cookies.get(ACCESS_COOKIE_NAME)
        return morsel.value if morsel else None
    except Exception:
        return None


def client_has_library_access(
    address: str, cookie_header: str | None = None, *, tailscale_verified: bool = False,
) -> bool:
    if is_this_host_client(address) or tailscale_verified:
        return True
    if not is_private_network_client(address):
        return False
    supplied = cookie_access_token(cookie_header)
    return bool(supplied and hmac.compare_digest(supplied, library_access_token()))


def pairing_code_is_valid(address: str, supplied: Any, now: float | None = None) -> bool:
    """Validate a short code with a small per-device brute-force budget."""

    if not is_private_network_client(address):
        return False
    timestamp = time.monotonic() if now is None else now
    with PAIRING_FAILURES_LOCK:
        recent = [
            attempt for attempt in PAIRING_FAILURES.get(address, [])
            if timestamp - attempt < PAIRING_WINDOW_SECONDS
        ]
        if len(recent) >= MAX_PAIRING_FAILURES:
            PAIRING_FAILURES[address] = recent
            return False
        valid = hmac.compare_digest(str(supplied or "").strip(), PAIRING_CODE)
        if valid:
            PAIRING_FAILURES.pop(address, None)
            return True
        recent.append(timestamp)
        PAIRING_FAILURES[address] = recent
        return False


def access_cookie_header() -> str:
    return (
        f"{ACCESS_COOKIE_NAME}={library_access_token()}; Path=/; "
        "Max-Age=31536000; HttpOnly; SameSite=Strict"
    )


def safe_title(value: str, fallback: str) -> str:
    cleaned = " ".join(value.replace("\x00", "").split()).strip()
    return (cleaned or fallback)[:120]


def parse_page_range(first_value: Any, last_value: Any, page_count: int) -> tuple[int, int]:
    try:
        first_page = int(str(first_value).strip())
        last_page = int(str(last_value).strip())
    except (TypeError, ValueError) as error:
        raise ValueError("請選擇分部譜的起始頁與結束頁") from error
    if first_page < 1 or last_page < first_page or last_page > page_count:
        raise ValueError(f"頁碼範圍必須介於 1 到 {page_count} 之間")
    return first_page, last_page


def extract_pdf_pages(source: Path, target: Path, first_page: int, last_page: int) -> None:
    raise RuntimeError("請使用 run-windows.py 啟動 PDF 處理服務")


def store_selected_part_pdf(
    pdf_bytes: Any,
    destination: Path,
    first_value: Any,
    last_value: Any,
) -> int:
    destination.parent.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex
    uploaded = destination.with_name(f".{destination.name}.{token}.uploading.pdf")
    selected = destination.with_name(f".{destination.name}.{token}.selected.pdf")
    try:
        source = io.BytesIO(pdf_bytes) if isinstance(pdf_bytes, bytes) else pdf_bytes
        size = 0
        with uploaded.open("wb") as output:
            while chunk := source.read(64 * 1024):
                if not isinstance(chunk, bytes):
                    raise ValueError("選取的檔案不是有效的 PDF")
                if size == 0 and not chunk.startswith(b"%PDF-"):
                    raise ValueError("選取的檔案不是有效的 PDF")
                size += len(chunk)
                if size > MAX_UPLOAD:
                    raise ValueError("PDF 超過 250 MB，請先壓縮後再試")
                output.write(chunk)
        if size == 0:
            raise ValueError("選取的檔案不是有效的 PDF")
        page_count = pdf_page_count(uploaded)
        first_page, last_page = parse_page_range(first_value, last_value, page_count)
        if first_page == 1 and last_page == page_count:
            uploaded.replace(destination)
        else:
            extract_pdf_pages(uploaded, selected, first_page, last_page)
            selected.replace(destination)
        ensure_shared_output_mode(destination)
        return page_count
    finally:
        uploaded.unlink(missing_ok=True)
        selected.unlink(missing_ok=True)


def ordered_page_files(pages_dir: Path) -> list[Path]:
    """Return rendered pages in page order.

    The renderer names pages ``page-1.png`` without padding, so a plain sort
    puts page 10 before page 2 and scrambles both the displayed score and the
    recognition order.
    """
    def page_number(path: Path) -> tuple[int, str]:
        match = re.search(r"page-(\d+)", path.name)
        return (int(match.group(1)) if match else 0, path.name)

    return sorted(pages_dir.glob("page-*.png"), key=page_number)


def render_pdf(pdf_path: Path, pages_dir: Path) -> list[str]:
    raise RuntimeError("請使用 run-windows.py 啟動 PDF 處理服務")


def pdf_page_count(pdf_path: Path) -> int:
    raise RuntimeError("請使用 run-windows.py 啟動 PDF 處理服務")


def uploaded_musicxml(data: bytes, filename: str) -> bytes:
    """Return validated, uncompressed score-partwise MusicXML bytes."""
    if not data or len(data) > MAX_MUSICXML_UPLOAD:
        raise ValueError("MusicXML 檔案為空或超過 50 MB")
    payload = data
    if data.startswith(b"PK\x03\x04") or filename.lower().endswith(".mxl"):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                def read_member(name: str) -> bytes:
                    member = archive.getinfo(name)
                    if member.file_size > MAX_MUSICXML_UPLOAD:
                        raise ValueError("MusicXML 解壓後超過 50 MB")
                    with archive.open(member) as handle:
                        content = handle.read(MAX_MUSICXML_UPLOAD + 1)
                    if len(content) > MAX_MUSICXML_UPLOAD:
                        raise ValueError("MusicXML 解壓後超過 50 MB")
                    return content

                candidate: str | None = None
                try:
                    container = ET.fromstring(read_member("META-INF/container.xml"))
                    for element in container.iter():
                        if element.tag.rsplit("}", 1)[-1] == "rootfile":
                            candidate = element.attrib.get("full-path")
                            if candidate:
                                break
                except (KeyError, ET.ParseError):
                    pass
                if not candidate:
                    candidate = next(
                        (
                            name for name in archive.namelist()
                            if name.lower().endswith((".xml", ".musicxml"))
                            and not name.startswith("META-INF/")
                        ),
                        None,
                    )
                if not candidate:
                    raise ValueError("壓縮檔裡找不到 MusicXML")
                payload = read_member(candidate)
        except (OSError, KeyError, zipfile.BadZipFile) as error:
            raise ValueError("MXL 壓縮檔無法讀取") from error
    try:
        root = ET.fromstring(payload)
    except ET.ParseError as error:
        raise ValueError("MusicXML 格式損壞") from error
    if root.tag.rsplit("}", 1)[-1] != "score-partwise":
        raise ValueError("目前只支援 score-partwise MusicXML")
    return payload


def _local_name(element: ET.Element) -> str:
    return element.tag.rsplit("}", 1)[-1]


def _child(element: ET.Element | None, name: str) -> ET.Element | None:
    if element is None:
        return None
    return next((item for item in element if _local_name(item) == name), None)


def _child_text(element: ET.Element | None, name: str, fallback: str = "") -> str:
    item = _child(element, name)
    return (item.text or "").strip() if item is not None else fallback


def extract_measure_map(omr_path: Path, output_path: Path) -> str:
    """Extract source-pixel measure rectangles from an Audiveris project."""
    pages: list[dict[str, Any]] = []
    measures: list[dict[str, Any]] = []
    sequence_index = 0
    with zipfile.ZipFile(omr_path) as archive:
        sheet_names = sorted(
            (
                name for name in archive.namelist()
                if re.fullmatch(r"sheet#\d+/sheet#\d+\.xml", name)
            ),
            key=lambda name: int(re.search(r"sheet#(\d+)", name).group(1)),  # type: ignore[union-attr]
        )
        for page_index, sheet_name in enumerate(sheet_names):
            root = ET.fromstring(archive.read(sheet_name))
            picture = _child(root, "picture")
            width = int(float(picture.attrib.get("width", "1"))) if picture is not None else 1
            height = int(float(picture.attrib.get("height", "1"))) if picture is not None else 1
            scale = _child(root, "scale")
            interline = _child(scale, "interline")
            interline_size = float(interline.attrib.get("main", "16")) if interline is not None else 16.0
            pages.append({"pageIndex": page_index, "width": width, "height": height})
            # One physical PDF sheet can contain several internal Audiveris
            # pages when an indented system is mistaken for a new movement.
            # They all use the same source image and therefore the same UI
            # pageIndex, but every internal page contributes measure stacks.
            for page in (item for item in root if _local_name(item) == "page"):
                for system in (item for item in page if _local_name(item) == "system"):
                    staff_points: list[tuple[float, float]] = []
                    for part in (item for item in system if _local_name(item) == "part"):
                        for staff in (item for item in part if _local_name(item) == "staff"):
                            lines = _child(staff, "lines")
                            if lines is None:
                                continue
                            for line in (item for item in lines if _local_name(item) == "line"):
                                for point in (item for item in line if _local_name(item) == "point"):
                                    if "x" in point.attrib and "y" in point.attrib:
                                        staff_points.append((float(point.attrib["x"]), float(point.attrib["y"])))
                    stacks = [
                        item for item in system
                        if _local_name(item) == "stack"
                        and item.attrib.get("special") != "CAUTIONARY"
                    ]
                    if not staff_points or not stacks:
                        continue
                    top = max(0.0, min(point[1] for point in staff_points) - interline_size * 3.0)
                    bottom = min(float(height), max(point[1] for point in staff_points) + interline_size * 3.0)
                    for stack in stacks:
                        left = max(0.0, float(stack.attrib.get("left", "0")))
                        right = min(float(width), float(stack.attrib.get("right", str(width))))
                        if right <= left:
                            continue
                        measures.append({
                            "pageIndex": page_index,
                            "sequenceIndex": sequence_index,
                            "rect": {
                                "x": left / width,
                                "y": top / height,
                                "width": (right - left) / width,
                                "height": max(1.0, bottom - top) / height,
                            },
                        })
                        sequence_index += 1
    if not measures:
        raise RuntimeError("辨識檔裡找不到小節座標")
    atomic_json(output_path, {
        "schemaVersion": 1,
        "source": "audiveris-original-pixels",
        "pages": pages,
        "measures": measures,
    })
    return output_path.name


def extract_score_parts(music_xml_path: Path) -> list[dict[str, Any]]:
    root = ET.parse(music_xml_path).getroot()
    parts: list[dict[str, Any]] = []
    for score_part in (item for item in root.iter() if _local_name(item) == "score-part"):
        part_id = score_part.attrib.get("id", f"part-{len(parts) + 1}")
        name = _child_text(score_part, "part-name", f"聲部 {len(parts) + 1}")
        abbreviation = _child_text(score_part, "part-abbreviation") or None
        instrument = next((item for item in score_part.iter() if _local_name(item) == "instrument-name"), None)
        midi = next((item for item in score_part.iter() if _local_name(item) == "midi-instrument"), None)
        instrument_name = (instrument.text or "").strip() if instrument is not None else None
        midi_program_text = _child_text(midi, "midi-program")
        midi_channel_text = _child_text(midi, "midi-channel")
        parts.append({
            "id": part_id,
            "name": name,
            "abbreviation": abbreviation,
            "instrumentName": instrument_name,
            "midiProgram": int(midi_program_text) if midi_program_text.isdigit() else None,
            "midiChannel": int(midi_channel_text) if midi_channel_text.isdigit() else None,
        })
    return parts


def store_background_musicxml(project: Path, payload: bytes, instrument_id: str) -> dict[str, Any]:
    output_path = project / "total-score.musicxml"
    temporary = project / "total-score.musicxml.uploading"
    write_to_disk(temporary, payload)
    try:
        detected_parts = extract_score_parts(temporary)
        if not detected_parts:
            raise ValueError("MusicXML 裡找不到任何聲部")
        temporary.replace(output_path)
        ensure_shared_output_mode(output_path)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise
    part_id = likely_own_part(detected_parts, instrument_id)
    if part_id:
        status = f"已加入總譜：{max(0, len(detected_parts) - 1)} 個其他分部"
    else:
        status = f"已匯入總譜 MusicXML：{len(detected_parts)} 個聲部；" + with_part("請選擇哪一軌是{part}", instrument_id)
    return {
        "totalMusicXml": output_path.name,
        "hasBackgroundDraft": True,
        "detectedParts": detected_parts,
        "partId": part_id,
        "backgroundNeedsSource": False,
        "backgroundProcessing": False,
        "backgroundStatus": status,
    }


def select_background_part(project: Path, part_id: str) -> dict[str, Any]:
    """Choose which full-score part is the song's own part (it is left out of the background)."""
    manifest = load_manifest(project)
    detected_parts = manifest.get("detectedParts")
    if not manifest.get("totalMusicXml") or not isinstance(detected_parts, list):
        raise ValueError("這首曲還沒有匯入總譜 MusicXML")
    valid_ids = {
        str(part.get("id") or "")
        for part in detected_parts
        if isinstance(part, dict)
    }
    if part_id not in valid_ids:
        raise ValueError(with_part("請從總譜裡選擇{part}聲部", song_instrument_id(manifest)))
    return save_manifest(
        project,
        partId=part_id,
        backgroundStatus=f"已加入總譜：{max(0, len(detected_parts) - 1)} 個其他分部",
    )


def run_managed_process(
    command: list[str],
    job: ProcessingJob,
    *,
    timeout_seconds: int,
) -> subprocess.CompletedProcess[str]:
    if job.cancelled.is_set():
        raise ProcessingCancelled("辨識已取消")
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    job.attach_process(process)
    deadline = time.monotonic() + timeout_seconds
    try:
        while True:
            if job.cancelled.is_set():
                if process.poll() is None:
                    process.terminate()
                try:
                    process.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.communicate()
                raise ProcessingCancelled("辨識已取消")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                if process.poll() is None:
                    process.terminate()
                try:
                    stdout, stderr = process.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    stdout, stderr = process.communicate()
                raise subprocess.TimeoutExpired(command, timeout_seconds, output=stdout, stderr=stderr)
            try:
                stdout, stderr = process.communicate(timeout=min(.25, remaining))
            except subprocess.TimeoutExpired:
                continue
            if job.cancelled.is_set():
                raise ProcessingCancelled("辨識已取消")
            return subprocess.CompletedProcess(command, process.returncode or 0, stdout, stderr)
    finally:
        job.detach_process(process)


def homr_executable() -> Path:
    """Locate homr without making a deployed app depend on a user account."""
    shared_runtime = ROOT / "homr-runtime" / "Scripts" / "homr.exe"
    override = os.environ.get("CLARINET_HOMR")
    return Path(override) if override else shared_runtime



HOMR = homr_executable()
_HOMR_PREFLIGHT_PATH: Path | None = None


def ensure_homr_ready(
    *,
    timeout_seconds: int = MAX_HOMR_START_SECONDS,
    force: bool = False,
) -> None:
    """Fail quickly when the shared recognizer cannot start.

    Importing homr exercises its Python home and native wheels without loading
    a score.  This catches incomplete bundles and Windows privacy stalls in
    seconds instead of leaving a tablet job in ``recognizing`` for ten minutes.
    A successful probe is cached for the life of this server process.
    """
    global _HOMR_PREFLIGHT_PATH

    marker = HOMR.resolve(strict=False)
    with HOMR_PREFLIGHT_LOCK:
        if not force and _HOMR_PREFLIGHT_PATH == marker:
            return
        redeploy_hint = f"請在 PC 重新部署「{APP_NAME}」"
        if not HOMR.is_file() or not os.access(HOMR, os.X_OK):
            raise RuntimeError(f"共用辨識引擎未安裝完整；{redeploy_hint}")
        try:
            completed = subprocess.run(
                [str(HOMR), "--help"],
                capture_output=True,
                text=True,
                timeout=timeout_seconds,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f"共用辨識引擎無法啟動；{redeploy_hint}") from error
        if completed.returncode != 0:
            raise RuntimeError(f"共用辨識引擎安裝損壞；{redeploy_hint}")
        _HOMR_PREFLIGHT_PATH = marker


def homr_installation_status() -> tuple[bool, str]:
    installed = HOMR.is_file() and os.access(HOMR, os.X_OK)
    override = os.environ.get("CLARINET_HOMR")
    shared_runtime = ROOT / "homr-runtime" / "Scripts" / "homr.exe"
    if override and HOMR.resolve(strict=False) == Path(override).resolve(strict=False):
        mode = "override"
    elif HOMR.resolve(strict=False) == shared_runtime.resolve(strict=False):
        mode = "shared"
    else:
        mode = "development"
    return installed, mode


def health_payload(
    client_address: str, cookie_header: str | None = None, *, tailscale_verified: bool = False,
) -> dict[str, Any]:
    """Report server and recognizer health without conflating the two.

    The desktop launchers use ``ok`` only to identify this service on port
    3000.  Recognition readiness stays separate so a damaged recognizer does
    not lock users out of already-imported songs, while deployment can still
    require ``recognizerReady`` before accepting a release.
    """
    recognizer_ready, recognizer_mode = homr_installation_status()
    authorized = client_has_library_access(client_address, cookie_header, tailscale_verified=tailscale_verified)
    return {
        "ok": True,
        "appVersion": app_version(),
        "appCommit": app_commit(),
        "authorized": authorized,
        "pairingRequired": is_private_network_client(client_address) and not authorized,
        "pairingCode": PAIRING_CODE if is_this_host_client(client_address) else None,
        "canWrite": authorized,
        "canControlHost": is_this_host_client(client_address),
        "memoryMode": "local",
        "recognizerReady": recognizer_ready,
        "recognizerMode": recognizer_mode,
        "pdfReaderReady": pdf_reader_python() is not None,
        "groupedHotspots": True,
    }


def parse_staff_boxes(text: str) -> list[dict[str, float]]:
    """Read homr ``--write-staff-positions`` rows into normalized staff boxes.

    Each row is ``class centre-x centre-y width height`` in image fractions.
    Rows are returned top to bottom, which is the order the systems are read.
    """
    boxes: list[dict[str, float]] = []
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        try:
            centre_x, centre_y, width, height = (float(value) for value in parts[1:5])
        except ValueError:
            continue
        if width <= 0 or height <= 0:
            continue
        boxes.append({
            "left": max(0.0, centre_x - width / 2),
            "right": min(1.0, centre_x + width / 2),
            "top": max(0.0, centre_y - height / 2),
            "bottom": min(1.0, centre_y + height / 2),
        })
    boxes.sort(key=lambda box: box["top"])
    return boxes


def homr_page_systems(root: ET.Element) -> list[list[ET.Element]]:
    """Group one page's measures into the systems homr printed them on."""
    systems: list[list[ET.Element]] = []
    for part in (item for item in root if _local_name(item) == "part"):
        for measure in (item for item in part if _local_name(item) == "measure"):
            starts_system = not systems
            for child in measure:
                if _local_name(child) == "print" and child.attrib.get("new-system") == "yes":
                    starts_system = True
                    break
            if starts_system:
                systems.append([])
            systems[-1].append(measure)
        break
    return systems


def measure_layout_weight(measure: ET.Element) -> float:
    """Approximate how wide a measure is engraved, from its event count.

    A rest is also a ``note`` element in MusicXML, so this counts both and a
    dense measure ends up proportionally wider than a whole-note one.
    """
    events = sum(1 for item in measure.iter() if _local_name(item) == "note")
    return float(max(1, events))


def run_homr_page(png_path: Path, job: ProcessingJob | None, timeout_seconds: int) -> tuple[Path, Path]:
    """Transcribe one rendered page and return its MusicXML and staff boxes."""
    command = [str(HOMR), "--write-staff-positions", str(png_path)]
    try:
        if job is None:
            completed = subprocess.run(command, capture_output=True, text=True, timeout=timeout_seconds)
            returncode, stdout, stderr = completed.returncode, completed.stdout, completed.stderr
        else:
            completed = run_managed_process(command, job, timeout_seconds=timeout_seconds)
            returncode, stdout, stderr = completed.returncode, completed.stdout, completed.stderr
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("辨識引擎超過 10 分鐘沒有回應；請重新辨識，若再次發生請重新啟動 PC") from error
    music_xml = png_path.with_suffix(".musicxml")
    staff_txt = png_path.with_suffix(".txt")
    if returncode != 0 or not music_xml.is_file():
        detail = (stderr or stdout or "").strip().splitlines()
        raise RuntimeError(detail[-1] if detail else "homr 沒有產生 MusicXML")
    return music_xml, staff_txt


# Sidecar that runs under homr's own Python: it reuses homr's segmentation
# (barlines, noteheads, stems) for the barline alignment and never writes
# MusicXML.  Positions are in the coordinates of the page image handed to it.
HOMR_SEGMENTATION_SCRIPT = '''\
import json, sys
import numpy as np
from homr.main import load_and_preprocess_predictions, predict_symbols
from homr.note_detection import combine_noteheads_with_stems
from homr.bar_line_detection import detect_bar_lines
png, dst = sys.argv[1], sys.argv[2]
pred, debug, to_in = load_and_preprocess_predictions(png, False, False, False)
sym = predict_symbols(debug, pred)
nws = combine_noteheads_with_stems(sym.noteheads, sym.stems_rest)
unit = float(np.median([n.notehead.size[1] for n in nws]))
heads = [n.notehead for n in nws]
stems = [n.stem for n in nws if n.stem is not None]
cand = [l for l in sym.bar_lines if not l.is_overlapping_with_any(heads) and not l.is_overlapping_with_any(stems)]
bars = detect_bar_lines(cand, unit)
sx = to_in((1.0, 1.0))[0] - to_in((0.0, 0.0))[0]
def box(b):
    cx, cy = to_in(b.center)
    return {"x": cx, "y": cy, "w": b.size[0] * sx, "h": b.size[1] * sx}
json.dump({"schemaVersion": 1, "unit_px": unit * sx, "bars": [box(b) for b in bars],
           "heads": [dict(box(n.notehead), stem=n.stem is not None) for n in nws]}, open(dst, "w"))
'''


def homr_python() -> Path:
    """The Python next to the selected homr (honours CLARINET_HOMR / homr-select.json)."""
    return HOMR.parent / ("python.exe" if os.name == "nt" else "python")


def homr_segmentation_path(page_png: Path) -> Path:
    return page_png.with_name(f"{page_png.stem}.homr-seg.json")


def run_homr_segmentation(page_png: Path, job: ProcessingJob | None, timeout_seconds: int) -> bool:
    """Write ``<page>.homr-seg.json`` next to a page; False means that page aligns the old way.

    Never raises except ``ProcessingCancelled``.  The sidecar writes to a temp
    name that is renamed only after a clean exit, so a killed run leaves no
    half file, and a file left by an earlier recognition is removed first so a
    failure never leaves stale boxes next to a new page.
    """
    seg_path = homr_segmentation_path(page_png)
    tmp_path = seg_path.with_name(seg_path.name + ".tmp")
    command = [str(homr_python()), "-c", HOMR_SEGMENTATION_SCRIPT, str(page_png), str(tmp_path)]
    try:
        seg_path.unlink(missing_ok=True)
        tmp_path.unlink(missing_ok=True)
        if job is None:
            completed = subprocess.run(command, capture_output=True, text=True, timeout=timeout_seconds)
        else:
            completed = run_managed_process(command, job, timeout_seconds=timeout_seconds)
        if completed.returncode != 0 or not tmp_path.is_file():
            return False
        os.replace(tmp_path, seg_path)
        return True
    except ProcessingCancelled:
        raise
    except Exception:
        return False
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def measure_duration(measure: ET.Element) -> int:
    """Total sounding length of a measure, ignoring chord members."""
    total = 0
    for note in (item for item in measure if _local_name(item) == "note"):
        if any(_local_name(child) == "chord" for child in note):
            continue
        duration = next((child for child in note if _local_name(child) == "duration"), None)
        if duration is None:
            continue
        try:
            total += int(duration.text or "0")
        except ValueError:
            continue
    return total


def read_measure_signature(measure: ET.Element, state: tuple[int, int, int]) -> tuple[int, int, int]:
    """Track divisions and time signature as they change through a part."""
    divisions, beats, beat_type = state
    for attributes in (item for item in measure if _local_name(item) == "attributes"):
        for child in attributes:
            name = _local_name(child)
            if name == "divisions":
                try:
                    divisions = int(child.text or divisions)
                except ValueError:
                    pass
            elif name == "time":
                for value in child:
                    try:
                        if _local_name(value) == "beats":
                            beats = int(value.text or beats)
                        elif _local_name(value) == "beat-type":
                            beat_type = int(value.text or beat_type)
                    except ValueError:
                        pass
    return divisions, beats, beat_type


def absorb_measure(target: ET.Element, extra: ET.Element) -> None:
    """Append a following measure's music onto the measure before it."""
    for child in list(extra):
        if _local_name(child) in {"print", "barline"}:
            continue
        target.append(child)


def coalesce_nonmusical_measures(
    pages: list[list[list[ET.Element]]],
) -> int:
    """Fold homr's structure-only phantom measures into a musical neighbour.

    homr occasionally emits attributes (clef/key/time) or a barline as its
    own measure, even though no note or rest belongs to that measure.  That
    shifts all later measure numbers and the playback highlight.  A real
    silent bar is represented by a ``note`` containing ``rest``, so only
    measures with no note element at all are eligible here.

    Keep the children before the following musical measure when possible,
    which preserves the meaning of leading attributes and left barlines.  An
    empty-only system is left untouched because removing it would make homr's
    staff-box count disagree with the number of systems on the page.
    """
    repaired = 0
    for systems in pages:
        for system in systems:
            if not any(any(_local_name(item) == "note" for item in measure) for measure in system):
                continue
            index = 0
            while index < len(system):
                measure = system[index]
                if any(_local_name(item) == "note" for item in measure):
                    index += 1
                    continue
                if _measure_multirest_count(measure) > 1:
                    # A printed multi-measure rest: homr writes it as one
                    # note-less measure, but it stands for real bars of
                    # silence, so it is not a phantom.
                    index += 1
                    continue
                if index + 1 < len(system):
                    target = system[index + 1]
                    for child in reversed(list(measure)):
                        target.insert(0, child)
                elif index > 0:
                    target = system[index - 1]
                    for child in list(measure):
                        target.append(child)
                else:
                    index += 1
                    continue
                del system[index]
                repaired += 1
    return repaired


def _measure_time(measure: ET.Element) -> ET.Element | None:
    """The ``time`` element a measure declares, if any."""
    for attributes in (item for item in measure if _local_name(item) == "attributes"):
        for child in attributes:
            if _local_name(child) == "time":
                return child
    return None


def drop_unprinted_page_meters(
    pages: list[list[list[ET.Element]]],
) -> int:
    """Remove a time signature homr invented at the top of a later page.

    homr 0.7.1 restates a time signature at the start of every page and, when
    none is printed there, derives it from the bars it read, e.g. 4/4 for a
    page of a 2/2 piece, or 3/4 for a page whose 4/4 bars only turn into 3/4
    further down. Each page is read on its own, so such a meter shows up as a
    change at the page turn. Drop it when it adds nothing (same bar length as
    the meter already running) or when the bars of the page's first system
    contradict it and agree with the running meter. A printed change, whose
    bars match it, stays. Only the first system is consulted: homr may miss a
    later printed change, and bars after it must not overrule the top one.
    """
    dropped = 0
    divisions, beats, beat_type = 1, 4, 4
    declared = False
    for page_index, systems in enumerate(pages):
        measures = [measure for system in systems for measure in system]
        if not measures:
            continue
        time = _measure_time(measures[0])
        if page_index > 0 and declared and time is not None:
            running = 4 * beats / beat_type
            page_divisions, new_beats, new_type = read_measure_signature(
                measures[0], (divisions, beats, beat_type)
            )
            proposed = 4 * new_beats / new_type
            lengths: list[float] = []
            first_system = next(system for system in systems if system)
            for offset, measure in enumerate(first_system):
                if offset > 0 and _measure_time(measure) is not None:
                    break
                page_divisions = read_measure_signature(measure, (page_divisions, new_beats, new_type))[0]
                duration = measure_duration(measure)
                if duration > 0 and page_divisions > 0:
                    lengths.append(duration / page_divisions)
            lengths.sort()
            typical = lengths[len(lengths) // 2] if lengths else None
            redundant = abs(proposed - running) < .001
            contradicted = (
                typical is not None
                and abs(typical - running) < .001
                and abs(typical - proposed) >= .001
            )
            if redundant or contradicted:
                for attributes in (item for item in measures[0] if _local_name(item) == "attributes"):
                    if time in list(attributes):
                        attributes.remove(time)
                dropped += 1
        for measure in measures:
            if _measure_time(measure) is not None:
                declared = True
            divisions, beats, beat_type = read_measure_signature(measure, (divisions, beats, beat_type))
    return dropped


def repair_split_measures(
    pages: list[list[list[ET.Element]]],
) -> int:
    """Join neighbouring measures that homr split at a spurious barline.

    An extra barline shows up as two part-length measures side by side, which
    shifts every printed measure number after it. Only merge when the pair adds
    up to exactly one bar, the second half starts no new system or time
    signature, and the bars around the pair are full bars of the meter. A run of
    short bars means the meter is wrong (e.g. 2/4 bars read under 4/4), not the
    barlines, and joining them would destroy correct measures. The meter carries
    over from page to page because homr rarely restates it on a later page.
    """
    repaired = 0
    state = (1, 4, 4)
    for systems in pages:
        for system in systems:
            index = 0
            while index < len(system) - 1:
                state = read_measure_signature(system[index], state)
                divisions, beats, beat_type = state
                expected = divisions * 4 * beats / beat_type
                first = measure_duration(system[index])
                second_measure = system[index + 1]
                starts_system = any(
                    _local_name(child) == "print" and child.attrib.get("new-system") == "yes"
                    for child in second_measure
                )
                changes_time = any(
                    _local_name(child) == "attributes"
                    and any(_local_name(value) == "time" for value in child)
                    for child in second_measure
                )
                second = measure_duration(second_measure)
                neighbours = [system[i] for i in (index - 1, index + 2) if 0 <= i < len(system)]
                corroborated = bool(neighbours) and all(
                    abs(measure_duration(neighbour) - expected) < .001 for neighbour in neighbours
                )
                if (
                    expected > 0
                    and not starts_system
                    and not changes_time
                    and corroborated
                    and 0 < first < expected
                    and 0 < second < expected
                    and abs(first + second - expected) < .001
                ):
                    absorb_measure(system[index], second_measure)
                    del system[index + 1]
                    repaired += 1
                    continue
                index += 1
            if system:
                state = read_measure_signature(system[-1], state)
    return repaired


def expand_multirest_measures(
    pages: list[list[list[ET.Element]]],
) -> set[int]:
    """Write each note-less multi-measure rest as the N measures it stands for.

    homr exports a printed multi-measure rest as a single measure holding only
    ``<multiple-rest>N</multiple-rest>``.  The player counts measures, so the
    marker measure gets a whole-bar rest and N - 1 hidden whole-bar rest
    measures follow it.  The bar length comes from the meter and divisions in
    force at the marker; when either was never stated, or the bar is not a
    whole number of divisions, nothing is invented and the marker is left as
    it is.

    homr 0.7.1 also writes the run already expanded: the marker holds a
    whole-bar rest and N - 1 plain rest bars follow.  Those bars are printed
    inside the marker's slot too, so they are reported like inserted ones, but
    only when exactly N - 1 plain rest bars follow (a bar with attributes,
    a barline or a direction is printed on its own).

    Returns the ``id`` of every hidden measure (inserted or already there).
    They carry no ``width`` (the caller must not give them one) so that they
    fold into the marker's printed rectangle.
    """
    inserted: set[int] = set()
    # 0 means "not stated yet": read_measure_signature would invent 4/4.
    signature = (0, 0, 0)
    for systems in pages:
        for system in systems:
            index = 0
            while index < len(system):
                measure = system[index]
                signature = read_measure_signature(measure, signature)
                count = _measure_multirest_count(measure)
                if count < 2:
                    index += 1
                    continue
                if any(_local_name(item) == "note" for item in measure):
                    following = system[index + 1:index + count]
                    if len(following) == count - 1 and all(_is_plain_rest_bar(item) for item in following):
                        inserted.update(id(item) for item in following)
                        index += count
                    else:
                        index += 1
                    continue
                divisions, beats, beat_type = signature
                bar = 0
                if min(signature) > 0 and divisions * 4 * beats % beat_type == 0:
                    bar = divisions * 4 * beats // beat_type
                if bar <= 0:
                    index += 1
                    continue
                closing = [
                    item for item in measure
                    if _local_name(item) == "barline" and item.attrib.get("location", "right") != "left"
                ]
                # The rest note goes before a closing barline; the barline
                # itself ends the last bar of the rest, not the first.
                measure.insert(list(measure).index(closing[0]) if closing else len(measure), _whole_bar_rest(bar))
                for item in closing:
                    measure.remove(item)
                for offset in range(1, count):
                    extra = ET.Element("measure")
                    extra.append(_whole_bar_rest(bar))
                    system.insert(index + offset, extra)
                    inserted.add(id(extra))
                for item in closing:
                    system[index + count - 1].append(item)
                index += count
    return inserted


def _is_plain_rest_bar(measure: ET.Element) -> bool:
    """One rest note and nothing printed of its own (no attributes, barline or direction)."""
    notes = [item for item in measure if _local_name(item) == "note"]
    if len(notes) != 1 or not any(_local_name(item) == "rest" for item in notes[0]):
        return False
    return all(_local_name(item) in {"note", "print"} for item in measure)


def _whole_bar_rest(duration: int) -> ET.Element:
    note = ET.Element("note")
    ET.SubElement(note, "rest", {"measure": "yes"})
    ET.SubElement(note, "duration").text = str(duration)
    return note


def merge_homr_pages(
    page_xml_paths: list[Path],
    output_path: Path,
) -> tuple[ET.Element, list[list[list[ET.Element]]]]:
    """Join per-page homr exports into one continuously numbered score.

    homr reads a single image at a time, so every page restarts at measure one
    and carries no page break. Renumber the measures, mark each page boundary,
    and give every measure a ``width`` so the player can lay out one rectangle
    per measure instead of collapsing them into a single highlight.
    """
    if not page_xml_paths:
        raise RuntimeError("homr 沒有產生任何 MusicXML")
    roots = [ET.fromstring(path.read_bytes()) for path in page_xml_paths]
    merged = roots[0]
    merged_part = next((item for item in merged if _local_name(item) == "part"), None)
    if merged_part is None:
        raise RuntimeError("homr 的 MusicXML 缺少聲部")
    # Group every page before detaching anything: the first page's measures
    # live in the element that is about to become the merged part, so reading
    # its systems after clearing would silently drop that page.
    pages: list[list[list[ET.Element]]] = [homr_page_systems(root) for root in roots]
    coalesce_nonmusical_measures(pages)
    drop_unprinted_page_meters(pages)
    # Expand after the meter repair (the bar length depends on it) and before
    # the split repair, which needs full bars on both sides of a pair.
    hidden = expand_multirest_measures(pages)
    repair_split_measures(pages)
    for measure in list(merged_part):
        if _local_name(measure) == "measure":
            merged_part.remove(measure)

    number = 0
    for page_index, systems in enumerate(pages):
        for system_index, system in enumerate(systems):
            # A bar hidden inside an expanded multi-measure rest is printed
            # inside the marker's slot, so it takes no layout share.
            printed = [measure for measure in system if id(measure) not in hidden]
            weights = {id(measure): measure_layout_weight(measure) for measure in printed}
            total = sum(weights.values()) or float(len(printed) or 1)
            for offset, measure in enumerate(system):
                number += 1
                measure.set("number", str(number))
                # songParser only lays out a measure of its own when the
                # measure carries a width, and homr never writes one.  A
                # hidden bar must stay without one: songParser then folds it
                # into the marker's rectangle.
                if id(measure) in weights:
                    measure.set("width", f"{200 * weights[id(measure)] / total * len(printed):.2f}")
                if page_index > 0 and system_index == 0 and offset == 0:
                    mark_page_break(measure)
                merged_part.append(measure)
    if number == 0:
        raise RuntimeError("homr 沒有辨識出任何小節")
    ET.ElementTree(merged).write(output_path, encoding="utf-8", xml_declaration=True)
    ensure_shared_output_mode(output_path)
    return merged, pages


def mark_page_break(measure: ET.Element) -> None:
    """Ensure a measure starts a new printed page and system."""
    for child in measure:
        if _local_name(child) == "print":
            child.set("new-page", "yes")
            child.set("new-system", "yes")
            return
    element = ET.Element("print")
    element.set("new-page", "yes")
    element.set("new-system", "yes")
    measure.insert(0, element)


BARLINE_MAP_SOURCE = "homr-barlines-v1"
_MULTIREST_SLOT_SQRT = 3.2
_MAX_SLOT_QUARTERS = 4.0


class _GrayscalePage:
    __slots__ = ("width", "height", "pixels")

    def __init__(self, width: int, height: int, pixels: bytes) -> None:
        self.width = width
        self.height = height
        self.pixels = pixels


class _StaffGeometry:
    __slots__ = ("anchors", "staff_space", "staff_left", "staff_right", "ink_threshold")

    def __init__(
        self,
        anchors: tuple[tuple[float, float], ...],
        staff_space: float,
        staff_left: int,
        staff_right: int,
        ink_threshold: int,
    ) -> None:
        self.anchors = anchors
        self.staff_space = staff_space
        self.staff_left = staff_left
        self.staff_right = staff_right
        self.ink_threshold = ink_threshold

    @property
    def staff_height(self) -> float:
        return 4.0 * self.staff_space

    def top_y(self, x: float) -> float:
        if len(self.anchors) == 1:
            return self.anchors[0][1]
        if x <= self.anchors[0][0]:
            ax0, ay0 = self.anchors[0]
            ax1, ay1 = self.anchors[1]
            slope = (ay1 - ay0) / max(1.0, ax1 - ax0)
            return ay0 + slope * (x - ax0)
        if x >= self.anchors[-1][0]:
            ax0, ay0 = self.anchors[-2]
            ax1, ay1 = self.anchors[-1]
            slope = (ay1 - ay0) / max(1.0, ax1 - ax0)
            return ay1 + slope * (x - ax1)
        for index in range(len(self.anchors) - 1):
            ax0, ay0 = self.anchors[index]
            ax1, ay1 = self.anchors[index + 1]
            if ax0 <= x <= ax1:
                ratio = (x - ax0) / max(1.0, ax1 - ax0)
                return ay0 + ratio * (ay1 - ay0)
        return self.anchors[0][1]


class _BarlineCandidate:
    __slots__ = ("x", "x_left", "x_right", "score", "is_double")

    def __init__(self, x: float, x_left: int, x_right: int, score: float, is_double: bool) -> None:
        self.x = x
        self.x_left = x_left
        self.x_right = x_right
        self.score = score
        self.is_double = is_double


class _PrintedSlot:
    __slots__ = ("member_count", "slot_quarters", "multi_rest", "extra_sqrt")

    def __init__(
        self,
        member_count: int,
        slot_quarters: list[float],
        multi_rest: bool,
        extra_sqrt: float,
    ) -> None:
        self.member_count = member_count
        self.slot_quarters = slot_quarters
        self.multi_rest = multi_rest
        self.extra_sqrt = extra_sqrt


def _load_grayscale_page(path: Path) -> _GrayscalePage | None:
    """Decode a rendered score page to 8-bit grayscale bytes via Pillow."""
    if not path.is_file():
        return None
    try:
        from PIL import Image
    except ImportError:
        return None
    try:
        with Image.open(path) as image:
            gray = image.convert("L")
            width, height = gray.size
            if width < 40 or height < 40:
                return None
            return _GrayscalePage(width=width, height=height, pixels=gray.tobytes())
    except OSError:
        return None


def _measure_multirest_count(measure: ET.Element) -> int:
    for child in measure:
        if _local_name(child) != "attributes":
            continue
        for attr in child:
            if _local_name(attr) != "measure-style":
                continue
            for item in attr:
                if _local_name(item) == "multiple-rest" and item.text:
                    try:
                        return int(item.text.strip())
                    except ValueError:
                        return 0
    return 0


def _measure_has_non_cue_pitch(measure: ET.Element) -> bool:
    for child in measure:
        if _local_name(child) != "note":
            continue
        if any(_local_name(item) == "cue" for item in child):
            continue
        if any(_local_name(item) == "pitch" for item in child):
            return True
    return False


def _is_multirest_continuation(measure: ET.Element, has_any_width: bool) -> bool:
    """Return True only when ``measure`` has positive evidence of being a hidden multi-rest bar."""
    if has_any_width and "width" in measure.attrib:
        return False
    if _measure_multirest_count(measure) > 1:
        return False
    if _measure_has_non_cue_pitch(measure):
        return False
    for child in measure:
        tag = _local_name(child)
        if tag == "attributes":
            if any(_local_name(item) in {"time", "key", "clef"} for item in child):
                return False
        elif tag == "barline":
            if any(_local_name(item) in {"repeat", "ending"} for item in child):
                return False
        elif tag == "direction":
            if any(_local_name(item) == "rehearsal" for item in child.iter()):
                return False
    return True


def group_system_printed_slots(
    system: list[ET.Element],
    running_divisions: int,
    running_fifths: int,
) -> tuple[list[_PrintedSlot], list[float], int, bool, int, int]:
    """Fold expanded multi-measure rests into printed slots and estimate weights.

    A ``<multiple-rest>N</multiple-rest>`` marker only folds the next ``N - 1``
    measures when all ``N - 1`` continuation bars exist in the same system and
    satisfy ``_is_multirest_continuation`` (preventing compressed markers from
    swallowing a separately printed rest or leaking across pitched bars).
    """
    divisions = max(1, running_divisions)
    fifths = running_fifths
    sys_fifths = running_fifths
    sys_has_time = False

    has_explicit_multirest = any(_measure_multirest_count(measure) > 1 for measure in system)
    has_any_width = any("width" in measure.attrib for measure in system[1:])

    slots: list[_PrintedSlot] = []
    skip_rest = 0
    for offset, measure in enumerate(system):
        has_time_here = False
        has_key_here = False
        has_clef_here = False
        mr_count = 0
        for child in measure:
            if _local_name(child) != "attributes":
                continue
            for attr in child:
                name = _local_name(attr)
                if name == "divisions" and attr.text:
                    try:
                        divisions = max(1, int(attr.text))
                    except ValueError:
                        pass
                elif name == "key":
                    has_key_here = True
                    for item in attr:
                        if _local_name(item) == "fifths" and item.text:
                            try:
                                fifths = int(item.text)
                            except ValueError:
                                pass
                elif name == "time":
                    has_time_here = True
                elif name == "clef":
                    has_clef_here = True
                elif name == "measure-style":
                    for item in attr:
                        if _local_name(item) == "multiple-rest" and item.text:
                            try:
                                mr_count = int(item.text.strip())
                            except ValueError:
                                pass
        if offset == 0:
            sys_fifths = fifths
            sys_has_time = has_time_here

        slot_quarters: list[float] = []
        for child in measure:
            if _local_name(child) != "note":
                continue
            if any(_local_name(item) in {"chord", "grace", "cue"} for item in child):
                continue
            voice = next(
                (item.text.strip() for item in child if _local_name(item) == "voice" and item.text),
                "1",
            )
            if voice != "1":
                continue
            dur_el = next((item for item in child if _local_name(item) == "duration"), None)
            try:
                dur_val = int(dur_el.text) if (dur_el is not None and dur_el.text) else divisions
            except ValueError:
                dur_val = divisions
            slot_quarters.append(max(0.0625, dur_val / divisions))

        fold = False
        if mr_count > 1:
            skip_rest = 0
        elif skip_rest > 0 and slots and _is_multirest_continuation(measure, has_any_width):
            fold = True
            skip_rest -= 1
        elif (
            not has_explicit_multirest
            and offset > 0
            and has_any_width
            and "width" not in measure.attrib
            and slots
            and _is_multirest_continuation(measure, has_any_width=True)
        ):
            fold = True

        if fold:
            slots[-1].member_count += 1
            slots[-1].multi_rest = True
        else:
            skip_rest = 0
            extra_sqrt = 0.0
            if offset > 0:
                if has_time_here:
                    extra_sqrt += 1.4
                if has_key_here:
                    extra_sqrt += 0.9
                if has_clef_here:
                    extra_sqrt += 1.0
            slots.append(_PrintedSlot(
                member_count=1,
                slot_quarters=slot_quarters,
                multi_rest=mr_count > 1,
                extra_sqrt=extra_sqrt,
            ))
            if mr_count > 1:
                needed_continuations = mr_count - 1
                following = system[offset + 1 : offset + 1 + needed_continuations]
                if len(following) == needed_continuations and all(
                    _is_multirest_continuation(item, has_any_width) for item in following
                ):
                    skip_rest = needed_continuations

    slot_sqrts: list[float] = []
    for slot in slots:
        if slot.multi_rest or slot.member_count > 1:
            bars = max(2, slot.member_count)
            value = _MULTIREST_SLOT_SQRT + 0.35 * math.log2(bars) + slot.extra_sqrt
        else:
            value = sum(
                math.sqrt(min(_MAX_SLOT_QUARTERS, quarters)) for quarters in slot.slot_quarters
            ) + slot.extra_sqrt
            if value <= 0:
                value = 1.0
        slot_sqrts.append(value)

    total_sqrt = sum(slot_sqrts) or 1.0
    count = max(1, len(slots))
    weights = [0.5 / count + 0.5 * value / total_sqrt for value in slot_sqrts]
    return slots, weights, sys_fifths, sys_has_time, divisions, fifths


def _locate_staff_lines(
    page: _GrayscalePage,
    x0: int,
    x1: int,
    y0: int,
    y1: int,
    est_staff_h: float,
) -> _StaffGeometry | None:
    """Locate the five horizontal staff lines with piecewise-linear vertical tracking."""
    width, height, pixels = page.width, page.height, page.pixels
    x0 = max(0, min(width - 1, x0))
    x1 = max(0, min(width - 1, x1))
    y0 = max(0, min(height - 1, y0))
    y1 = max(0, min(height - 1, y1))
    span_x = x1 - x0
    span_y = y1 - y0
    if span_x < 40 or span_y < 16:
        return None

    samples: list[int] = []
    for y in range(y0, y1 + 1, 2):
        row_off = y * width
        samples.extend(pixels[row_off + x0 : row_off + x1 + 1 : 4])
    if not samples:
        return None
    samples.sort()
    background = samples[int(len(samples) * 0.85)]
    ink_threshold = max(65, min(215, background - 52))

    def detect_slice(
        sx0: int,
        sx1: int,
        sp_hint: float | None = None,
        yt_hint: float | None = None,
        yt_radius: int = 16,
        min_end_line_cov: float = 0.0,
    ) -> tuple[float, float, float] | None:
        sx0 = max(0, sx0)
        sx1 = min(width - 1, sx1)
        slice_w = sx1 - sx0 + 1
        if slice_w < 25:
            return None
        row_counts = [0.0] * (span_y + 1)
        for dy in range(span_y + 1):
            row_off = (y0 + dy) * width
            row = pixels[row_off + sx0 : row_off + sx1 + 1]
            row_counts[dy] = sum(1 for px in row if px < ink_threshold) / slice_w

        est_sp = sp_hint if sp_hint is not None else max(4.0, est_staff_h / 4.0)
        if sp_hint is not None:
            sp_min = max(3.5, sp_hint - 0.8)
            sp_max = min(span_y / 4.1, sp_hint + 0.8)
            steps_sp = 6
        else:
            sp_min = max(3.5, est_sp * 0.65)
            sp_max = min(span_y / 4.1, est_sp * 1.45)
            steps_sp = max(8, int((sp_max - sp_min) * 4))

        best_score = -1.0
        best_params: tuple[float, float] | None = None
        for step in range(steps_sp + 1):
            sp = sp_min + (sp_max - sp_min) * step / max(1, steps_sp)
            max_yt = int(span_y - 4.0 * sp)
            if max_yt < 0:
                continue
            if yt_hint is not None:
                lo_yt = max(0, int(yt_hint - y0 - yt_radius))
                hi_yt = min(max_yt, int(yt_hint - y0 + yt_radius))
            else:
                lo_yt, hi_yt = 0, max_yt
            for yt_i in range(lo_yt, hi_yt + 1):
                line_sum = 0.0
                top_peak = 0.0
                bot_peak = 0.0
                for line_idx in range(5):
                    cy = int(round(yt_i + line_idx * sp))
                    peak = row_counts[cy]
                    if cy > 0 and row_counts[cy - 1] > peak:
                        peak = row_counts[cy - 1]
                    if cy < span_y and row_counts[cy + 1] > peak:
                        peak = row_counts[cy + 1]
                    if line_idx == 0:
                        top_peak = peak
                    elif line_idx == 4:
                        bot_peak = peak
                    line_sum += peak
                if min_end_line_cov > 0.0 and (top_peak < min_end_line_cov or bot_peak < min_end_line_cov):
                    continue
                space_sum = 0.0
                for space_idx in range(4):
                    cy = int(round(yt_i + (space_idx + 0.5) * sp))
                    if 0 <= cy <= span_y:
                        space_sum += row_counts[cy]
                score = line_sum - 0.5 * space_sum
                if score > best_score:
                    best_score = score
                    best_params = (y0 + yt_i, sp)

        if best_params is None or best_score < 0.9:
            return None

        yt_base, sp = best_params
        offsets: list[float] = []
        for line_idx in range(5):
            cy = int(round(yt_base + line_idx * sp)) - y0
            lo = max(0, cy - 2)
            hi = min(span_y, cy + 2)
            num = sum((y0 + idx) * row_counts[idx] for idx in range(lo, hi + 1))
            den = sum(row_counts[idx] for idx in range(lo, hi + 1))
            if den > 0:
                offsets.append((num / den) - line_idx * sp)
        return (sum(offsets) / len(offsets) if offsets else yt_base), sp, best_score

    global_res = detect_slice(x0, x1)
    if global_res is None:
        return None
    global_yt, global_sp, _ = global_res

    n_segs = 4 if span_x >= 400 else (2 if span_x >= 180 else 1)
    raw_segs: list[tuple[float, float, float, float, int, int]] = []
    sp_vals = [global_sp]
    for seg in range(n_segs):
        sx0 = x0 + int(span_x * seg / n_segs)
        sx1 = x0 + int(span_x * (seg + 1) / n_segs)
        seg_res = detect_slice(sx0, sx1, sp_hint=global_sp, yt_hint=global_yt)
        if seg_res is not None and abs(seg_res[0] - global_yt) <= 18.0:
            raw_segs.append((0.5 * (sx0 + sx1), seg_res[0], seg_res[1], seg_res[2], sx0, sx1))
            sp_vals.append(seg_res[1])
    sp = sorted(sp_vals)[len(sp_vals) // 2]

    # Reject single-segment 1-staff-line jumps caused by dense ledger beams
    # below or above a staff: require a 3-of-4 consensus line (ranked by count
    # then geometric fit). Interior outliers re-lock directly; outer/endpoint
    # outliers only re-lock when the remaining 3 segments form a tight linear
    # consensus and the re-locked position confirms all five lines at y_pred.
    if len(raw_segs) >= 4:
        inlier_tol = max(3.5, 0.28 * sp)
        kink_thresh = max(6.0, 0.55 * sp)
        best_line: tuple[float, float, float, float] | None = None
        best_inlier_xs: tuple[float, float] = (0.0, 0.0)
        best_key: tuple[int, float, float] = (0, float("-inf"), -1.0)
        for idx_a in range(len(raw_segs)):
            xa, ya = raw_segs[idx_a][0], raw_segs[idx_a][1]
            for idx_b in range(idx_a + 1, len(raw_segs)):
                xb, yb = raw_segs[idx_b][0], raw_segs[idx_b][1]
                if abs(xb - xa) < 1.0:
                    continue
                inlier_cnt = 0
                inlier_err = 0.0
                inlier_score = 0.0
                inlier_xs: list[float] = []
                for cx, cy, _, sc, _, _ in raw_segs:
                    y_pred = ya + (yb - ya) * (cx - xa) / (xb - xa)
                    err = abs(cy - y_pred)
                    if err <= inlier_tol:
                        inlier_cnt += 1
                        inlier_err += err
                        inlier_score += sc
                        inlier_xs.append(cx)
                key = (inlier_cnt, -inlier_err, inlier_score)
                if key > best_key:
                    best_key = key
                    best_line = (xa, ya, xb, yb)
                    best_inlier_xs = (min(inlier_xs), max(inlier_xs)) if inlier_xs else (0.0, 0.0)
        if best_line is not None and best_key[0] >= 3:
            xa, ya, xb, yb = best_line
            slope = (yb - ya) / (xb - xa)
            min_ix, max_ix = best_inlier_xs
            outer_linear = (-best_key[1]) <= 0.25 * sp
            tight_radius = max(3, int(round(inlier_tol)))

            def outer_line_half_covs(y_start: float, line_slope: float, line_idx: int) -> tuple[float, float]:
                mid_x = (sx0 + sx1) // 2
                covs: list[float] = []
                for hx0, hx1 in ((sx0, mid_x), (mid_x, sx1)):
                    hw = max(1, hx1 - hx0 + 1)
                    hits = 0
                    for xx in range(hx0, hx1 + 1):
                        cy_line = int(round(y_start + line_slope * (xx - sx0) + line_idx * sp))
                        for dy in (-1, 0, 1):
                            yy = cy_line + dy
                            if 0 <= yy < height and pixels[yy * width + xx] < ink_threshold:
                                hits += 1
                                break
                    covs.append(hits / hw)
                return covs[0], covs[1]

            def accept_outer_relock(
                idx_seg: int,
                cx_seg: float,
                cy_seg: float,
                relocked_y: float,
            ) -> bool:
                y_pred_sx0 = ya + slope * (sx0 - xa)
                gained_idx = 0 if cy_seg > relocked_y else 4
                lost_idx = 4 if cy_seg > relocked_y else 0
                gained_l, gained_r = outer_line_half_covs(y_pred_sx0, slope, gained_idx)
                if min(gained_l, gained_r) < 0.50:
                    return False

                # Moving this anchor bends the staff all the way to its
                # neighbouring anchors (and past the box edge for an endpoint),
                # so barline preservation is checked over that whole span, not
                # only inside this segment's slice.
                edge_margin = max(35, int(0.035 * width))
                check_x0 = int(raw_segs[idx_seg - 1][0]) if idx_seg > 0 else max(0, x0 - edge_margin)
                check_x1 = (
                    int(math.ceil(raw_segs[idx_seg + 1][0]))
                    if idx_seg + 1 < len(raw_segs)
                    else min(width - 1, x1 + edge_margin)
                )
                orig_anchors = tuple((ax, ay) for ax, ay, *_ in raw_segs)
                pred_anchors = tuple(
                    (ax, relocked_y) if k == idx_seg else (ax, ay)
                    for k, (ax, ay, *_) in enumerate(raw_segs)
                )
                orig_cands = [
                    cand
                    for cand in _detect_barline_candidates(
                        page,
                        _StaffGeometry(orig_anchors, sp, check_x0, check_x1, ink_threshold),
                    )
                    if cand.score >= 1.2
                ]
                pred_cands = [
                    cand
                    for cand in _detect_barline_candidates(
                        page,
                        _StaffGeometry(pred_anchors, sp, check_x0, check_x1, ink_threshold),
                    )
                    if cand.score >= 1.2
                ]
                pos_tol = max(4.0, 0.35 * sp)
                if not all(
                    any(abs(pc.x - oc.x) <= pos_tol for pc in pred_cands)
                    for oc in orig_cands
                ):
                    return False
                if any(
                    all(abs(pc.x - oc.x) > pos_tol for oc in orig_cands)
                    for pc in pred_cands
                ):
                    return True
                lost_l, lost_r = outer_line_half_covs(cy_seg, 0.0, lost_idx)
                return min(lost_l, lost_r) < 0.70

            refined_segs: list[tuple[float, float, float, float, int, int]] = []
            for idx_seg, (cx, cy, seg_sp, sc, sx0, sx1) in enumerate(raw_segs):
                y_pred = ya + slope * (cx - xa)
                is_interior = min_ix < cx < max_ix
                if abs(cy - y_pred) < kink_thresh or (not is_interior and not outer_linear):
                    refined_segs.append((cx, cy, seg_sp, sc, sx0, sx1))
                else:
                    relocked = detect_slice(
                        sx0,
                        sx1,
                        sp_hint=sp,
                        yt_hint=y_pred,
                        yt_radius=tight_radius,
                        min_end_line_cov=0.0 if is_interior else 0.20,
                    )
                    min_score_ratio = 0.55 if is_interior else 0.75
                    if (
                        relocked is not None
                        and abs(relocked[0] - y_pred) <= inlier_tol
                        and relocked[2] >= min_score_ratio * sc
                        and (is_interior or accept_outer_relock(idx_seg, cx, cy, relocked[0]))
                    ):
                        refined_segs.append((cx, relocked[0], relocked[1], relocked[2], sx0, sx1))
                    else:
                        refined_segs.append((cx, cy, seg_sp, sc, sx0, sx1))
            raw_segs = refined_segs

    anchors: list[tuple[float, float]] = [(cx, cy) for cx, cy, _, _, _, _ in raw_segs]
    if not anchors:
        anchors = [(0.5 * (x0 + x1), global_yt)]

    provisional = _StaffGeometry(
        anchors=tuple(anchors),
        staff_space=sp,
        staff_left=x0,
        staff_right=x1,
        ink_threshold=ink_threshold,
    )

    search_left = max(0, x0 - int(0.28 * width))
    search_right = min(width - 1, x1 + int(0.12 * width))
    flags: list[bool] = []
    for x in range(search_left, search_right + 1):
        yt = provisional.top_y(x)
        hits = 0
        for line_idx in range(5):
            cy = int(round(yt + line_idx * sp))
            for dy in (-2, -1, 0, 1, 2):
                yy = cy + dy
                if 0 <= yy < height and pixels[yy * width + x] < ink_threshold:
                    hits += 1
                    break
        flags.append(hits >= 4)

    # Walk outward from inside the homr box so detached vertical margin text
    # separated by a blank gap cannot pull staff_left/staff_right off the staff.
    mid_idx = max(0, min(len(flags) - 1, ((x0 + x1) // 2) - search_left))
    x0_idx = max(0, min(len(flags) - 1, x0 - search_left))
    x1_idx = max(0, min(len(flags) - 1, x1 - search_left))
    gap_limit = max(20, int(1.6 * sp))

    start_r = max(mid_idx, x1_idx - max(30, int(2.5 * sp)))
    last_true = start_r
    blank_run = 0
    for idx in range(start_r, len(flags)):
        if flags[idx]:
            last_true = idx
            blank_run = 0
        else:
            blank_run += 1
            if idx >= x1_idx and blank_run >= gap_limit:
                break
    det_right = search_left + last_true

    start_l = min(mid_idx, x0_idx + max(30, int(2.5 * sp)))
    first_true = start_l
    blank_run = 0
    for idx in range(start_l, -1, -1):
        if flags[idx]:
            first_true = idx
            blank_run = 0
        else:
            blank_run += 1
            if idx <= x0_idx and blank_run >= gap_limit:
                break
    det_left = search_left + first_true

    max_inward = max(35, int(0.035 * width))
    staff_left = min(det_left, x0 + max_inward)
    staff_right = max(det_right, x1 - max_inward)
    if staff_right <= staff_left + 20:
        return None
    return _StaffGeometry(
        anchors=tuple(anchors),
        staff_space=sp,
        staff_left=staff_left,
        staff_right=staff_right,
        ink_threshold=ink_threshold,
    )


def _interline_ink_profile(
    page: _GrayscalePage,
    yt: float,
    sp: float,
    thresh: int,
    sx0: int,
    sx1: int,
) -> tuple[float, float]:
    """Measure average and peak ink density across the four inter-line spaces."""
    sx0 = max(0, sx0)
    sx1 = min(page.width - 1, sx1)
    if sx1 <= sx0:
        return 0.0, 0.0
    width, height, pixels = page.width, page.height, page.pixels
    space_fracs: list[float] = []
    for space_idx in range(4):
        sy0 = max(0, int(round(yt + (space_idx + 0.22) * sp)))
        sy1 = min(height - 1, int(round(yt + (space_idx + 0.78) * sp)))
        if sy1 < sy0:
            continue
        dark = 0
        total = 0
        for yy in range(sy0, sy1 + 1):
            row_off = yy * width
            row = pixels[row_off + sx0 : row_off + sx1 + 1]
            dark += sum(1 for px in row if px < thresh)
            total += len(row)
        space_fracs.append(dark / max(1, total))
    if not space_fracs:
        return 0.0, 0.0
    return sum(space_fracs) / len(space_fracs), max(space_fracs)


def _detect_barline_candidates(
    page: _GrayscalePage,
    staff: _StaffGeometry,
) -> list[_BarlineCandidate]:
    """Detect and score candidate vertical barlines spanning line 1 to line 5."""
    width, height, pixels = page.width, page.height, page.pixels
    x_start, x_end = staff.staff_left, staff.staff_right
    sp = staff.staff_space
    staff_h = staff.staff_height
    thresh = staff.ink_threshold

    col_raw_cov: list[float] = []
    col_cov: list[float] = []
    col_run: list[float] = []
    col_ends_ok: list[bool] = []
    col_above: list[float] = []
    col_below: list[float] = []

    end_band = max(2, int(round(0.32 * sp)))
    protrude_h = max(3, int(round(0.75 * sp)))

    for x in range(x_start, x_end + 1):
        yt = staff.top_y(x)
        iy_top = max(0, int(round(yt)))
        iy_bot = min(height - 1, int(round(yt + staff_h)))
        n_rows = max(1, iy_bot - iy_top + 1)

        raw_dark_cnt = 0
        dark_cnt = 0
        cur_run = 0
        max_run = 0
        gap_allow = 0
        top_dark = 0
        bot_dark = 0

        for idx_y, y in enumerate(range(iy_top, iy_bot + 1)):
            row_off = y * width
            raw_px = pixels[row_off + x]
            if raw_px < thresh:
                raw_dark_cnt += 1
            px = raw_px
            if x > 0 and pixels[row_off + x - 1] < px:
                px = pixels[row_off + x - 1]
            if x + 1 < width and pixels[row_off + x + 1] < px:
                px = pixels[row_off + x + 1]
            if px < thresh:
                dark_cnt += 1
                cur_run += 1
                gap_allow = 0
                if cur_run > max_run:
                    max_run = cur_run
                if idx_y < end_band:
                    top_dark += 1
                if idx_y >= n_rows - end_band:
                    bot_dark += 1
            else:
                gap_allow += 1
                if gap_allow <= 1:
                    cur_run += 1
                else:
                    cur_run = 0

        raw_cov = raw_dark_cnt / n_rows
        cov = dark_cnt / n_rows
        run_frac = min(1.0, max_run / n_rows)
        min_end = max(1, int(end_band * 0.55))
        ends_ok = top_dark >= min_end and bot_dark >= min_end

        ab_dark = 0
        ab_tot = 0
        for dy in range(3, 3 + protrude_h):
            yy = iy_top - dy
            if yy >= 0:
                ab_tot += 1
                row_off = yy * width
                px = pixels[row_off + x]
                if x > 0 and pixels[row_off + x - 1] < px:
                    px = pixels[row_off + x - 1]
                if x + 1 < width and pixels[row_off + x + 1] < px:
                    px = pixels[row_off + x + 1]
                if px < thresh:
                    ab_dark += 1
        bl_dark = 0
        bl_tot = 0
        for dy in range(3, 3 + protrude_h):
            yy = iy_bot + dy
            if yy < height:
                bl_tot += 1
                row_off = yy * width
                px = pixels[row_off + x]
                if x > 0 and pixels[row_off + x - 1] < px:
                    px = pixels[row_off + x - 1]
                if x + 1 < width and pixels[row_off + x + 1] < px:
                    px = pixels[row_off + x + 1]
                if px < thresh:
                    bl_dark += 1

        col_raw_cov.append(raw_cov)
        col_cov.append(cov)
        col_run.append(run_frac)
        col_ends_ok.append(ends_ok)
        col_above.append(ab_dark / max(1, ab_tot))
        col_below.append(bl_dark / max(1, bl_tot))

    def build_confined_stroke(sub_i: int, sub_j: int, max_sw: int) -> dict[str, Any] | None:
        if sub_j - sub_i + 1 > max_sw:
            return None
        abs_left = x_start + sub_i
        abs_right = x_start + sub_j
        cx_sub = 0.5 * (abs_left + abs_right)
        yt_sub = staff.top_y(cx_sub)
        yb_sub = yt_sub + 4.0 * sp
        iy_top = max(0, int(round(yt_sub)))
        iy_bot = min(height - 1, int(round(yb_sub)))
        total_rows = max(1, iy_bot - iy_top + 1)

        dark_rows = 0
        best_run = 0
        cur_run = 0
        top_dark = False
        bot_dark = False
        for yy in range(iy_top, iy_bot + 1):
            row_off = yy * width
            is_dark = False
            for xx in range(abs_left, abs_right + 1):
                if pixels[row_off + xx] < thresh:
                    is_dark = True
                    break
            if is_dark:
                dark_rows += 1
                cur_run += 1
                if cur_run > best_run:
                    best_run = cur_run
                if yy <= iy_top + 2:
                    top_dark = True
                if yy >= iy_bot - 2:
                    bot_dark = True
            else:
                cur_run = 0

        cov = dark_rows / total_rows
        run_frac = best_run / total_rows
        if not (top_dark and bot_dark) or cov < 0.80 or run_frac < 0.78:
            return None

        ab_dark = 0
        ab_tot = 0
        for dy in range(3, 3 + protrude_h):
            yy = iy_top - dy
            if yy >= 0:
                ab_tot += 1
                row_off = yy * width
                if any(pixels[row_off + xx] < thresh for xx in range(abs_left, abs_right + 1)):
                    ab_dark += 1

        bl_dark = 0
        bl_tot = 0
        for dy in range(3, 3 + protrude_h):
            yy = iy_bot + dy
            if yy < height:
                bl_tot += 1
                row_off = yy * width
                if any(pixels[row_off + xx] < thresh for xx in range(abs_left, abs_right + 1)):
                    bl_dark += 1

        above = ab_dark / max(1, ab_tot)
        below = bl_dark / max(1, bl_tot)
        return {
            "x": cx_sub,
            "x_left": abs_left,
            "x_right": abs_right,
            "cov": cov,
            "run": run_frac,
            "above": above,
            "below": below,
            "clean_ends": above <= 0.25 and below <= 0.25,
        }

    raw_strokes: list[dict[str, Any]] = []
    n_cols = len(col_cov)
    split_trigger_w = max(5, int(0.45 * sp))
    i = 0
    while i < n_cols:
        if col_cov[i] >= 0.80 and col_run[i] >= 0.78 and col_ends_ok[i]:
            j = i
            while j + 1 < n_cols and col_cov[j + 1] >= 0.72 and col_run[j + 1] >= 0.70:
                j += 1
            stroke_w = j - i + 1
            near_right = (x_start + j) >= (x_end - int(3.0 * sp))
            max_sw = max(16, int(1.25 * sp)) if near_right else max(12, int(0.85 * sp))
            emitted_subs: list[dict[str, Any]] = []
            if stroke_w > split_trigger_w:
                # A 3-px horizontal window can bridge the 2-3px white gap inside
                # an interior double barline (||) or repeat sign. Split wide runs
                # symmetrically on single-column coverage, validate each sub-stroke
                # strictly within its own columns (no borrowing from neighbors), and
                # only replace the parent run when >= 2 valid sub-strokes survive so
                # single strokes keep their original bounds and primary cov+run ranking.
                sub_runs: list[tuple[int, int]] = []
                k = i
                while k <= j:
                    if col_raw_cov[k] >= 0.65:
                        left_k = k
                        while left_k > i and col_raw_cov[left_k - 1] >= 0.60:
                            left_k -= 1
                        right_k = k
                        while right_k + 1 <= j and col_raw_cov[right_k + 1] >= 0.60:
                            right_k += 1
                        if sub_runs and left_k <= sub_runs[-1][1] + 1:
                            sub_runs[-1] = (sub_runs[-1][0], max(sub_runs[-1][1], right_k))
                        else:
                            sub_runs.append((left_k, right_k))
                        k = right_k + 1
                    else:
                        k += 1
                for sub_i, sub_j in sub_runs:
                    built = build_confined_stroke(sub_i, sub_j, max_sw)
                    if built is not None:
                        emitted_subs.append(built)
            if len(emitted_subs) >= 2:
                raw_strokes.extend(emitted_subs)
            elif stroke_w <= max_sw:
                # Break cov+run ties on single-column raw coverage so protrusion
                # is measured on the ink core rather than an empty 3-px halo column.
                best_k = max(
                    range(i, j + 1),
                    key=lambda k: (col_cov[k] + col_run[k], col_raw_cov[k]),
                )
                above = col_above[best_k]
                below = col_below[best_k]
                raw_strokes.append({
                    "x": x_start + (i + j) / 2.0,
                    "x_left": x_start + i,
                    "x_right": x_start + j,
                    "cov": col_cov[best_k],
                    "run": col_run[best_k],
                    "above": above,
                    "below": below,
                    "clean_ends": above <= 0.25 and below <= 0.25,
                })
            i = j + 1
        else:
            i += 1

    clusters: list[dict[str, Any]] = []
    # Merge at most two clean-ended parallel strokes separated by a genuine
    # narrow clear whitespace gap (||, |:, :|, final) so adjacent note stems
    # cannot absorb a barline, chain past two strokes, or cancel protrusions.
    merge_gap = max(4, int(round(0.50 * sp)))
    max_double_span = max(14, int(1.5 * sp))
    for stroke in raw_strokes:
        can_merge = False
        if (
            clusters
            and clusters[-1]["count"] == 1
            and clusters[-1]["clean_ends"]
            and stroke["clean_ends"]
        ):
            gap = stroke["x_left"] - clusters[-1]["x_right"]
            total_span = stroke["x_right"] - clusters[-1]["x_left"] + 1
            if 2 <= gap <= merge_gap and total_span <= max_double_span:
                if gap >= 3:
                    mid_x = 0.5 * (clusters[-1]["x_right"] + stroke["x_left"])
                    _, inner_max = _interline_ink_profile(
                        page,
                        staff.top_y(mid_x),
                        sp,
                        thresh,
                        clusters[-1]["x_right"] + 1,
                        stroke["x_left"] - 1,
                    )
                    can_merge = inner_max <= 0.35
                else:
                    can_merge = True
        if can_merge:
            cluster = clusters[-1]
            cluster["count"] = 2
            cluster["x_right"] = stroke["x_right"]
            cluster["x"] = 0.5 * (cluster["x_left"] + cluster["x_right"])
            cluster["cov"] = max(cluster["cov"], stroke["cov"])
            cluster["run"] = max(cluster["run"], stroke["run"])
            cluster["above"] = max(cluster["above"], stroke["above"])
            cluster["below"] = max(cluster["below"], stroke["below"])
        else:
            clusters.append({
                "x": stroke["x"],
                "x_left": stroke["x_left"],
                "x_right": stroke["x_right"],
                "count": 1,
                "cov": stroke["cov"],
                "run": stroke["run"],
                "above": stroke["above"],
                "below": stroke["below"],
                "clean_ends": stroke["clean_ends"],
            })

    candidates: list[_BarlineCandidate] = []
    check_w = max(4, int(round(0.75 * sp)))
    gap_px = max(2, int(round(0.18 * sp)))
    near_w = max(2, int(round(0.30 * sp)))
    detached_blob_cap = 0.45
    for cluster in clusters:
        cx = cluster["x"]
        yt = staff.top_y(cx)
        left_avg, left_max = _interline_ink_profile(
            page, yt, sp, thresh, cluster["x_left"] - gap_px - check_w, cluster["x_left"] - gap_px
        )
        right_avg, right_max = _interline_ink_profile(
            page, yt, sp, thresh, cluster["x_right"] + gap_px, cluster["x_right"] + gap_px + check_w
        )
        is_double = cluster["count"] >= 2
        protrude_pen = (0.50 if cluster["above"] > 0.60 else 0.0) + (0.50 if cluster["below"] > 0.60 else 0.0)
        blob_pen = 0.0
        if not is_double:
            max_side_blob = max(left_max, right_max)
            avg_side = max(left_avg, right_avg)
            if max_side_blob > 0.52:
                blob_pen += 0.95
            elif max_side_blob > 0.34:
                blob_pen += 0.45
            if avg_side > 0.28:
                blob_pen += 0.40
            if blob_pen > detached_blob_cap:
                # A stem's notehead is fused to it; a barline is followed by the
                # next bar's notes only after clear whitespace. When the strips
                # touching both sides of the stroke are clean, the side ink is a
                # neighbouring note, not this stroke's head.
                _, near_left = _interline_ink_profile(
                    page, yt, sp, thresh, cluster["x_left"] - 1 - near_w, cluster["x_left"] - 1
                )
                _, near_right = _interline_ink_profile(
                    page, yt, sp, thresh, cluster["x_right"] + 1, cluster["x_right"] + 1 + near_w
                )
                if max(near_left, near_right) <= 0.15:
                    blob_pen = detached_blob_cap
        elif min(left_max, right_max) > 0.55:
            # A genuine double/repeat barline always has at least one clean outer side.
            blob_pen += 0.60

        score = (
            1.25 * cluster["cov"]
            + 0.85 * cluster["run"]
            + (0.60 if is_double else 0.0)
            - protrude_pen
            - blob_pen
        )
        if score > 0.70:
            candidates.append(_BarlineCandidate(
                x=cx,
                x_left=cluster["x_left"],
                x_right=cluster["x_right"],
                score=score,
                is_double=is_double,
            ))
    return candidates


def _find_music_left(
    page: _GrayscalePage,
    staff: _StaffGeometry,
    fifths: int,
    has_time: bool,
    music_right: float,
    first_interior_x: float | None,
) -> float:
    """Estimate where bar 1 starts after clef/key/time and snap into a clean local gap."""
    sp = staff.staff_space
    s_left = float(staff.staff_left)
    est_header = sp * (4.0 + 0.95 * min(7, abs(fifths)) + (2.3 if has_time else 0.0))
    est_left = min(music_right - 2.0 * sp, s_left + est_header)
    if first_interior_x is not None and est_left > first_interior_x - 1.5 * sp:
        est_left = max(s_left + 2.8 * sp, first_interior_x - 2.2 * sp)

    # Nudge within a small window to land in the whitespace gap after clef/key/time
    # rather than slicing through a time signature digit or the opening notehead.
    lo = max(int(s_left + 2.8 * sp), int(est_left - 0.9 * sp))
    hi = min(int(music_right - 2.0 * sp), int(est_left + 0.9 * sp))
    if first_interior_x is not None:
        hi = min(hi, int(first_interior_x - 1.5 * sp))
    if hi <= lo + 2:
        return est_left

    best_x = est_left
    best_cost = float("inf")
    step = max(2, int(round(0.25 * sp)))
    half_strip = max(2, int(round(0.22 * sp)))
    for x in range(lo, hi + 1, step):
        yt = staff.top_y(x)
        avg_ink, max_ink = _interline_ink_profile(
            page, yt, sp, staff.ink_threshold, x - half_strip, x + half_strip
        )
        # Prefer clean vertical whitespace close to the engraved header estimate
        cost = avg_ink + 0.6 * max_ink + 0.08 * abs(x - est_left) / max(1.0, sp)
        if cost < best_cost:
            best_cost = cost
            best_x = float(x)
    return best_x


def _staff_lines_continue(
    page: _GrayscalePage,
    staff: _StaffGeometry,
    x_from: int,
    x_to: int,
) -> bool:
    """Return True when the 5 horizontal staff lines keep running across [x_from, x_to]."""
    lo = max(0, x_from)
    hi = min(page.width - 1, x_to)
    if hi - lo < 2:
        return False
    sp = staff.staff_space
    thresh = staff.ink_threshold
    pixels = page.pixels
    width = page.width
    height = page.height
    staff_cols = 0
    total_cols = hi - lo + 1
    for x in range(lo, hi + 1):
        yt = staff.top_y(float(x))
        lines_hit = 0
        for li in range(5):
            ly = int(round(yt + li * sp))
            hit = False
            for dy in (-1, 0, 1):
                yy = ly + dy
                if 0 <= yy < height and pixels[yy * width + x] < thresh:
                    hit = True
                    break
            if hit:
                lines_hit += 1
        if lines_hit >= 3:
            staff_cols += 1
    return (staff_cols / total_cols) >= 0.45


def _align_system_dp(
    page: _GrayscalePage,
    staff: _StaffGeometry,
    candidates: list[_BarlineCandidate],
    slots: list[_PrintedSlot],
    weights: list[float],
    fifths: int,
    has_time: bool,
    job: ProcessingJob | None = None,
) -> tuple[list[tuple[float, float]], int, int]:
    """Select K-1 interior barlines via DP using soft engraving-width priors."""
    k_slots = len(weights)
    sp = staff.staff_space
    s_left = float(staff.staff_left)
    s_right = float(staff.staff_right)

    # Snap music_right to a closing barline near the staff's right edge only when
    # the 5 staff lines actually end there (or the candidate is right on/past
    # s_right), so a narrow closing measure or cautionary time signature is never
    # clipped while trailing specks past a genuine closing barline still trim back.
    music_right = s_right
    single_terminal_tol = max(12.0, 1.1 * sp)
    double_terminal_tol = max(18.0, 2.2 * sp)
    terminal_cands = [
        c for c in candidates
        if abs(c.x_right - s_right) <= (double_terminal_tol if c.is_double else single_terminal_tol)
        and (
            c.x_right >= s_right - 2.0
            or not _staff_lines_continue(page, staff, c.x_right + 2, int(round(s_right)))
        )
    ]
    if terminal_cands:
        music_right = float(max(terminal_cands, key=lambda c: c.x_right).x_right)

    earliest_x = s_left + sp * (3.4 + 0.8 * min(7, abs(fifths)))
    est_span = max(1.0, music_right - earliest_x)
    min_slot_w = max(0.9 * sp, est_span * 0.01)

    interior = [
        c for c in candidates
        if c.x > earliest_x + 1.2 * sp and c.x < music_right - min_slot_w
    ]
    # Bound interior candidates so DP stays fast even on speckled or dense systems.
    max_candidates = min(120, max(36, k_slots * 3))
    if len(interior) > max_candidates:
        interior = sorted(
            sorted(interior, key=lambda c: c.score, reverse=True)[:max_candidates],
            key=lambda c: c.x,
        )
    first_cand_x = interior[0].x if interior else None
    music_left = _find_music_left(page, staff, fifths, has_time, music_right, first_cand_x)

    if k_slots <= 1:
        return [(music_left, music_right)], 0, 0

    span = max(1.0, music_right - music_left)
    if k_slots * min_slot_w > span:
        # Impossible to fit k_slots at min_slot_w: skip DP allocation and fall back immediately.
        rects: list[tuple[float, float]] = []
        cursor = music_left
        for weight in weights:
            nxt = cursor + weight * span
            rects.append((cursor, nxt))
            cursor = nxt
        return rects, 0, k_slots - 1
    cum_w: list[float] = []
    acc = 0.0
    for weight in weights[:-1]:
        acc += weight
        cum_w.append(acc)

    nodes: list[tuple[float, float, bool]] = [(c.x, c.score, True) for c in interior]
    for cw in cum_w:
        vx = music_left + cw * span
        # Always retain the virtual fallback so DP can enforce min_slot_w before
        # choosing between a nearby candidate and a virtual boundary.
        nodes.append((vx, -3.5, False))
    nodes.sort(key=lambda item: (item[0], 0 if item[2] else 1))

    n_nodes = len(nodes)
    n_bounds = k_slots - 1

    has_long_mr = any(slot.member_count >= 4 for slot in slots)
    lambda_w = 2.0 if has_long_mr else 2.6
    lambda_pos = 0.25 if has_long_mr else 0.45

    def slot_cost(
        x_prev: float,
        x_curr: float,
        slot_idx: int,
        target_cum: float | None,
    ) -> float | None:
        width_px = x_curr - x_prev
        if width_px < min_slot_w:
            return None
        w_actual = width_px / span
        target_w = weights[slot_idx]
        slot = slots[slot_idx]
        is_mr = slot.multi_rest or slot.member_count > 1
        lw = lambda_w * (0.25 if slot.member_count >= 4 else (0.45 if is_mr else 1.0))
        log_dev = math.log(max(1e-4, w_actual) / max(1e-4, target_w))
        # Softly cap extreme single-bar width deviations (e.g. a narrow pickup or
        # closing bar) so DP never discards a real barline to invent a fake split.
        cost = -lw * min(1.15, math.log1p(log_dev * log_dev))
        if target_cum is not None:
            pos_actual = (x_curr - music_left) / span
            lp = lambda_pos * (0.25 if is_mr else 1.0)
            cost -= lp * ((pos_actual - target_cum) ** 2) * k_slots
        return cost

    neg_inf = -1e18
    dp = [[neg_inf] * n_nodes for _ in range(n_bounds)]
    parent = [[-1] * n_nodes for _ in range(n_bounds)]

    for j, (x_j, node_sc, _) in enumerate(nodes):
        sc = slot_cost(music_left, x_j, 0, cum_w[0])
        if sc is not None:
            dp[0][j] = node_sc + sc

    for b in range(1, n_bounds):
        if job is not None and job.cancelled.is_set():
            raise ProcessingCancelled("辨識已取消")
        tcum = cum_w[b]
        for j in range(b, n_nodes):
            x_j, node_sc, _ = nodes[j]
            best_v = neg_inf
            best_p = -1
            for i in range(b - 1, j):
                prev_v = dp[b - 1][i]
                if prev_v <= neg_inf * 0.5:
                    continue
                sc = slot_cost(nodes[i][0], x_j, b, tcum)
                if sc is None:
                    continue
                val = prev_v + node_sc + sc
                if val > best_v:
                    best_v = val
                    best_p = i
            dp[b][j] = best_v
            parent[b][j] = best_p

    best_final = neg_inf
    best_last = -1
    for j in range(n_bounds - 1, n_nodes):
        prev_v = dp[n_bounds - 1][j]
        if prev_v <= neg_inf * 0.5:
            continue
        sc = slot_cost(nodes[j][0], music_right, k_slots - 1, None)
        if sc is None:
            continue
        val = prev_v + sc
        if val > best_final:
            best_final = val
            best_last = j

    if best_last < 0:
        rects: list[tuple[float, float]] = []
        cursor = music_left
        for weight in weights:
            nxt = cursor + weight * span
            rects.append((cursor, nxt))
            cursor = nxt
        return rects, 0, n_bounds

    chosen: list[tuple[float, float, bool]] = []
    cur = best_last
    for b in range(n_bounds - 1, -1, -1):
        chosen.append(nodes[cur])
        cur = parent[b][cur]
    chosen.reverse()

    matched_real = sum(1 for _, _, is_real in chosen if is_real)
    bounds = [music_left] + [node_x for node_x, _, _ in chosen] + [music_right]
    return [(bounds[idx], bounds[idx + 1]) for idx in range(k_slots)], matched_real, n_bounds


_HOMR_SEG_STAFF_MARGIN_SP = 1.0
_HOMR_SEG_BAR_MATCH_SP = 0.6
_HOMR_SEG_VETO_EDGE_SP = 0.35
_HOMR_SEG_BOOST_SCORE = 3.0
_HOMR_SEG_NEW_SCORE = 1.5
_HOMR_SEG_END_MIN_SP = 1.5
_HOMR_SEG_END_MAX_SP = 8.0
_HOMR_SEG_END_HEAD_SP = 0.3
_HOMR_SEG_END_KEEP_SP = 0.6
_HOMR_SEG_CLOSING_SINGLE_PX = 12.0
_HOMR_SEG_CLOSING_SINGLE_SP = 1.1
_HOMR_SEG_CLOSING_DOUBLE_PX = 18.0
_HOMR_SEG_CLOSING_DOUBLE_SP = 2.2


def _seg_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _seg_boxes_valid(items: Any, *, stems: bool) -> bool:
    if not isinstance(items, list):
        return False
    for item in items:
        if not isinstance(item, dict):
            return False
        if not all(_seg_number(item.get(key)) for key in ("x", "y", "w", "h")):
            return False
        if stems and not isinstance(item.get("stem"), bool):
            return False
    return True


def _load_homr_segmentation(page_png: Path) -> dict[str, Any] | None:
    """Read the sidecar's boxes for a page; None when absent or not usable."""
    try:
        data = json.loads(homr_segmentation_path(page_png).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    if not _seg_boxes_valid(data.get("bars"), stems=False) or not _seg_boxes_valid(data.get("heads"), stems=True):
        return None
    return data


def _apply_homr_segmentation(
    candidates: list[_BarlineCandidate],
    staff: _StaffGeometry,
    seg: dict[str, Any],
) -> tuple[list[_BarlineCandidate], int | None]:
    """Bend the barline candidates toward homr's own segmentation.

    Returns new candidates (the caller's objects are left alone) and, when
    homr sees the last barline clearly before the staff's printed edge with
    nothing after it, the right edge the DP should use instead.
    """
    sp = staff.staff_space

    def in_staff(box: dict[str, Any]) -> bool:
        top = staff.top_y(box["x"])
        return (
            top - _HOMR_SEG_STAFF_MARGIN_SP * sp
            <= box["y"]
            <= top + staff.staff_height + _HOMR_SEG_STAFF_MARGIN_SP * sp
        )

    bars = [bar for bar in seg["bars"] if in_staff(bar)]
    all_heads = [head for head in seg["heads"] if in_staff(head)]
    stemmed = [head for head in all_heads if head["stem"]]

    # A candidate on the edge of a stemmed notehead is a stem, unless homr also
    # sees a bar there or it is a double barline.
    cands: list[_BarlineCandidate] = []
    for cand in candidates:
        near_bar = any(abs(bar["x"] - cand.x) <= _HOMR_SEG_BAR_MATCH_SP * sp for bar in bars)
        on_stem_edge = any(
            min(abs(cand.x - (head["x"] - head["w"] / 2)), abs(cand.x - (head["x"] + head["w"] / 2)))
            <= _HOMR_SEG_VETO_EDGE_SP * sp
            for head in stemmed
        )
        if on_stem_edge and not near_bar and not cand.is_double:
            continue
        cands.append(_BarlineCandidate(cand.x, cand.x_left, cand.x_right, cand.score, cand.is_double))

    # Every homr bar lifts the candidates it matches, or becomes one.
    for bar in bars:
        near = [cand for cand in cands if abs(cand.x - bar["x"]) <= _HOMR_SEG_BAR_MATCH_SP * sp]
        if near:
            for cand in near:
                cand.score = max(cand.score, _HOMR_SEG_BOOST_SCORE)
        else:
            cands.append(_BarlineCandidate(
                bar["x"], int(bar["x"] - bar["w"] / 2), int(bar["x"] + bar["w"] / 2),
                _HOMR_SEG_NEW_SCORE, False,
            ))
    cands.sort(key=lambda cand: cand.x)

    staff_right = staff.staff_right
    ends = [
        bar for bar in bars
        if _HOMR_SEG_END_MIN_SP * sp < staff_right - bar["x"] < _HOMR_SEG_END_MAX_SP * sp
        and not any(head["x"] > bar["x"] + _HOMR_SEG_END_HEAD_SP * sp for head in all_heads)
    ]
    closing_at_edge = any(staff_right - bar["x"] <= _HOMR_SEG_END_MIN_SP * sp for bar in bars) or any(
        abs(cand.x_right - staff_right) <= (
            max(_HOMR_SEG_CLOSING_DOUBLE_PX, _HOMR_SEG_CLOSING_DOUBLE_SP * sp) if cand.is_double
            else max(_HOMR_SEG_CLOSING_SINGLE_PX, _HOMR_SEG_CLOSING_SINGLE_SP * sp)
        )
        for cand in cands
    )
    if ends and not closing_at_edge:
        last = max(ends, key=lambda bar: bar["x"])
        kept = [cand for cand in cands if cand.x <= last["x"] + _HOMR_SEG_END_KEEP_SP * sp]
        return kept, int(round(last["x"] + last["w"] / 2))
    return cands, None


# Reconciling the XML's measures with the slots printed on one system. Runs only for pages that have a
# segmentation sidecar; without one the DP's answer stands as it always did.
_MULTIREST_BAR_THICK_MIN_SP = 0.45
_MULTIREST_BAR_THICK_MAX_SP = 1.4
_MULTIREST_BAR_LEN_MIN_SP = 3.0
_MULTIREST_BAR_MERGE_GAP_SP = 0.5
_MULTIREST_BAR_CENTRE_TOL_SP = 0.3
_MULTIREST_BAR_BREAK_COLUMNS = 2
_RECON_CLUSTER_SP = 2.5
_RECON_CONTENT_WEIGHT = 2
_RECON_END_DISTANCE_SP = 5.0
_RECON_HEADS_WINDOW_SP = 4.0
_RECON_HEAD_MARGIN_SP = 0.3
_RECON_MAX_HYPOTHESES = 256
_RECON_CONFIRMED_TOL_PX = 0.01
# Placing a barline the DP had to invent, from homr's noteheads (all sizes in staff spaces unless noted).
_HEAD_BARLINE_GAP_SP = 1.3  # the common engraving distance from a barline to the next notehead's left edge
_HEAD_BARLINE_AFTER_HEAD_SP = 0.2  # a barline keeps at least this far from the previous head's right edge
_HEAD_BARLINE_EDGE_PX = 1.0  # and at least this many pixels from the confirmed barlines around it
# Header width a slot gains from a time / key / clef change, in the same square-root units as the slot
# weights of group_system_printed_slots.
_RECON_TIME_EXTRA_SQRT = 1.4
_RECON_KEY_EXTRA_SQRT = 0.9
_RECON_CLEF_EXTRA_SQRT = 1.0
_RECON_MULTIREST_BARS_SQRT = 0.35
# Tie-break between hypotheses with the same score: the less drastic reading wins.
_RECON_TIER_RANK = {"fold": 0, "drop": 1, "gap": 2}


def _detect_multirest_bars(page: _GrayscalePage, staff: _StaffGeometry) -> list[tuple[float, float]]:
    """Return the x-ranges of multi-measure-rest bars on a staff.

    A multirest is drawn as a thick horizontal bar centred on the middle staff line and several staff
    spaces long. A staff line is far thinner, a whole or half rest is as thick but barely over a staff
    space long, and a beam hangs off a notehead and so is not centred. Gaps under half a staff space
    (a serif at either end, a speck) join neighbouring pieces.
    """
    width, height, pixels = page.width, page.height, page.pixels
    sp = staff.staff_space
    threshold = staff.ink_threshold
    reach = int(round(_MULTIREST_BAR_THICK_MAX_SP * sp)) + 2
    thickness: list[int] = []
    for x in range(int(staff.staff_left), int(staff.staff_right) + 1):
        middle = staff.top_y(x) + 2.0 * sp
        y_mid = int(round(middle))
        # Thickness of the dark run through the middle line (the line may sit a pixel or two off).
        y_ink = None
        for dy in (0, -1, 1, -2, 2):
            yy = y_mid + dy
            if 0 <= yy < height and pixels[yy * width + x] < threshold:
                y_ink = yy
                break
        if y_ink is None:
            thickness.append(0)
            continue
        up = y_ink
        while up - 1 >= 0 and y_ink - (up - 1) <= reach and pixels[(up - 1) * width + x] < threshold:
            up -= 1
        down = y_ink
        while down + 1 < height and (down + 1) - y_ink <= reach and pixels[(down + 1) * width + x] < threshold:
            down += 1
        centred = abs(0.5 * (up + down) - middle) <= _MULTIREST_BAR_CENTRE_TOL_SP * sp
        thickness.append(down - up + 1 if centred else 0)

    low = _MULTIREST_BAR_THICK_MIN_SP * sp
    high = _MULTIREST_BAR_THICK_MAX_SP * sp
    pieces: list[tuple[float, float]] = []
    start: int | None = None
    last = 0
    miss = 0
    for index, value in enumerate(thickness + [0] * (_MULTIREST_BAR_BREAK_COLUMNS + 2)):
        if low <= value <= high:
            if start is None:
                start = index
            last = index
            miss = 0
        elif start is not None:
            miss += 1
            if miss > _MULTIREST_BAR_BREAK_COLUMNS:
                if last - start + 1 >= _MULTIREST_BAR_LEN_MIN_SP * sp:
                    pieces.append((staff.staff_left + start, staff.staff_left + last))
                start = None

    bars: list[tuple[float, float]] = []
    for left, right in pieces:
        if bars and left - bars[-1][1] <= _MULTIREST_BAR_MERGE_GAP_SP * sp:
            bars[-1] = (bars[-1][0], right)
        else:
            bars.append((left, right))
    return bars


def _recon_measure_class(measure: ET.Element) -> str:
    """'note' (has a pitch), 'rest1' (one rest, or a bare multirest marker), 'rests', or 'empty' (no notes)."""
    notes = [child for child in measure if _local_name(child) == "note"]
    if not notes:
        return "rest1" if _measure_multirest_count(measure) > 1 else "empty"
    if any(_local_name(item) in ("pitch", "unpitched") for note in notes for item in note):
        return "note"
    return "rest1" if len(notes) == 1 else "rests"


def _recon_attribute_names(measure: ET.Element) -> set[str]:
    return {_local_name(attr) for child in measure if _local_name(child) == "attributes" for attr in child}


def _recon_barline_flags(measure: ET.Element) -> tuple[bool, bool, bool]:
    """(special barline on the left, special barline on the right, forward repeat)."""
    left = right = forward = False
    for child in measure:
        if _local_name(child) != "barline":
            continue
        location = child.attrib.get("location", "right")
        special = any(_local_name(item) in ("repeat", "ending", "bar-style") for item in child)
        is_forward = any(
            _local_name(item) == "repeat" and item.attrib.get("direction") == "forward" for item in child
        )
        if is_forward or location == "left":
            left = left or special
            forward = forward or is_forward
        else:
            right = right or special
    return left, right, forward


def _recon_breaks_before(measure: ET.Element) -> bool:
    """True when engraving starts a new group here, so a multirest cannot run across this measure's left edge."""
    left, _, forward = _recon_barline_flags(measure)
    has_rehearsal = any(
        _local_name(item) == "rehearsal"
        for child in measure
        if _local_name(child) == "direction"
        for item in child.iter()
    )
    return bool(
        _measure_multirest_count(measure) > 1
        or _recon_attribute_names(measure) & {"time", "key", "clef"}
        or has_rehearsal
        or left
        or forward
    )


def _recon_breaks_after(measure: ET.Element) -> bool:
    return _recon_barline_flags(measure)[1]


def _recon_build_units(system: list[ET.Element]) -> list[dict[str, Any]]:
    """Measures with notes, each carrying the empty measures (no <note> at all) that ride on it."""
    units: list[dict[str, Any]] = []
    pending: list[int] = []
    for index, measure in enumerate(system):
        kind = _recon_measure_class(measure)
        if kind == "empty":
            pending.append(index)
            continue
        units.append({"i": index, "kind": kind, "lead": pending, "trail": []})
        pending = []
    if pending and units:
        units[-1]["trail"] = pending
    return units


def _recon_rest_subruns(system: list[ET.Element], units: list[dict[str, Any]]) -> list[list[list[int]]]:
    """Maximal runs of single-whole-rest units, cut into sub-runs wherever engraving starts a new group."""
    runs: list[list[list[int]]] = []
    current: list[list[int]] | None = None
    for unit_index, unit in enumerate(units):
        if unit["kind"] != "rest1":
            current = None
            continue
        measure = system[unit["i"]]
        lead_break = any(
            _recon_breaks_before(system[j]) or _recon_breaks_after(system[j]) for j in unit["lead"]
        )
        previous_break = unit_index > 0 and _recon_breaks_after(system[units[unit_index - 1]["i"]])
        if current is None:
            current = [[unit_index]]
            runs.append(current)
        elif _recon_breaks_before(measure) or lead_break or previous_break:
            current.append([unit_index])
        else:
            current[-1].append(unit_index)
    return runs


def _recon_fold_hypotheses(system: list[ET.Element], units: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Every way to print the runs of whole rests: folded into one multirest, unfolded, or joined across sub-runs.

    The XML's multirest markers are not reliable, so each reading is a hypothesis. Each hypothesis is a
    list of groups ``{"units": [...], "kind": "mr" | "rest" | "note"}``.
    """
    per_run: list[list[list[list[int]]]] = []
    for run in _recon_rest_subruns(system, units):
        options: list[list[list[int]]] = []
        count = len(run)
        for folds in itertools.product((True, False), repeat=count):
            if any((not folded) and len(sub) == 1 for folded, sub in zip(folds, run)):
                continue  # a single measure is the same folded or not
            for joins in itertools.product((False, True), repeat=max(0, count - 1)):
                if any(join and not (folds[k] and folds[k + 1]) for k, join in enumerate(joins)):
                    continue
                groups: list[list[int]] = []
                for k, sub in enumerate(run):
                    if folds[k]:
                        if k > 0 and joins[k - 1]:
                            groups[-1].extend(sub)
                        else:
                            groups.append(list(sub))
                    else:
                        groups.extend([unit] for unit in sub)
                options.append(groups)
        per_run.append(options)
    total = 1
    for options in per_run:
        total *= len(options)
    if total > _RECON_MAX_HYPOTHESES:
        return []

    hypotheses: list[list[dict[str, Any]]] = []
    for combo in itertools.product(*per_run) if per_run else [()]:
        by_first = {group[0]: group for groups in combo for group in groups}
        covered = {unit for groups in combo for group in groups for unit in group}
        result: list[dict[str, Any]] = []
        for unit_index, unit in enumerate(units):
            if unit_index in by_first:
                group = by_first[unit_index]
                marked = _measure_multirest_count(system[units[group[0]]["i"]]) > 1
                result.append({"units": list(group), "kind": "mr" if (len(group) > 1 or marked) else "rest"})
            elif unit_index in covered:
                continue
            else:
                result.append({
                    "units": [unit_index],
                    "kind": "rest" if unit["kind"] in ("rest1", "rests") else "note",
                })
        hypotheses.append(result)
    return hypotheses


def _recon_measure_info(
    system: list[ET.Element], start_divisions: int, start_fifths: int
) -> list[dict[str, Any]]:
    """Per measure: voice-1 quarter lengths (the slot routine's own count), header extra, multirest marker."""
    info: list[dict[str, Any]] = []
    divisions, fifths = start_divisions, start_fifths
    for measure in system:
        one, _, _, _, divisions_next, fifths_next = group_system_printed_slots([measure], divisions, fifths)
        names = _recon_attribute_names(measure)
        extra = (
            (_RECON_TIME_EXTRA_SQRT if "time" in names else 0.0)
            + (_RECON_KEY_EXTRA_SQRT if "key" in names else 0.0)
            + (_RECON_CLEF_EXTRA_SQRT if "clef" in names else 0.0)
        )
        info.append({
            "quarters": one[0].slot_quarters,
            "extra": extra,
            "mr": _measure_multirest_count(measure),
        })
        divisions, fifths = divisions_next, fifths_next
    return info


def _recon_group_members(units: list[dict[str, Any]], group: dict[str, Any]) -> list[int]:
    """The XML measure indices a hypothesis group covers, in order, with the empty measures riding on it."""
    members: list[int] = []
    for position, unit_index in enumerate(group["units"]):
        unit = units[unit_index]
        lead = [] if (position == 0 and group.get("skip_lead")) else unit["lead"]
        members += lead + [unit["i"]] + unit["trail"]
    return members + group.get("extra_members", [])


def _recon_make_slots(
    units: list[dict[str, Any]], groups: list[dict[str, Any]], info: list[dict[str, Any]]
) -> tuple[list[_PrintedSlot], list[float]]:
    """Printed slots and DP weights for one hypothesis, built the way group_system_printed_slots builds them."""
    slots: list[_PrintedSlot] = []
    values: list[float] = []
    for group_index, group in enumerate(groups):
        members = _recon_group_members(units, group)
        quarters: list[float] = []
        for unit_index in group["units"]:
            unit = units[unit_index]
            if not (group["kind"] == "note" and unit["kind"] != "note" and len(group["units"]) > 1):
                quarters += info[unit["i"]]["quarters"]
        first = members[0] if members else None
        extra = info[first]["extra"] if (group_index > 0 and first is not None) else 0.0
        multi = group["kind"] in ("mr", "gap") or (
            group["kind"] == "rest" and any(info[units[ui]["i"]]["mr"] > 1 for ui in group["units"])
        )
        if multi:
            bars = max(2, len(group["units"]))
            value = _MULTIREST_SLOT_SQRT + _RECON_MULTIREST_BARS_SQRT * math.log2(bars) + extra
        else:
            value = sum(math.sqrt(min(_MAX_SLOT_QUARTERS, q)) for q in quarters) + extra
            if value <= 0:
                value = 1.0
        slots.append(_PrintedSlot(len(members), quarters, multi, extra))
        values.append(value)
    total = sum(values) or 1.0
    count = max(1, len(slots))
    return slots, [0.5 / count + 0.5 * value / total for value in values]


class _ReconEvidence:
    """What the page and homr's boxes say about one system."""

    __slots__ = ("sp", "head_xs", "bars", "lead_x", "trail_x")

    def __init__(
        self,
        sp: float,
        head_xs: list[float],
        bars: list[tuple[float, float]],
        lead_x: float | None,
        trail_x: float | None,
    ) -> None:
        self.sp = sp
        self.head_xs = head_xs
        self.bars = bars
        self.lead_x = lead_x
        self.trail_x = trail_x


def _recon_judge(
    result: tuple[list[tuple[float, float]], int, int],
    cands: list[_BarlineCandidate],
    kinds: list[str],
    evidence: _ReconEvidence,
    need_bar: list[bool] | None = None,
) -> tuple[tuple[int, int], dict[str, int]]:
    """Score a DP result against what the page shows; lower is better, (99, 99) is ruled out.

    The first number is virtual boundaries + confirmed barlines left unused + weight * contradictions; the
    second leaves the contradictions out. A barline the detectors missed is common; an H-bar or two
    noteheads that are not there are not, hence the weight.
    """
    rects, matched, needed = result
    sp = evidence.sp
    chosen = [right for _, right in rects[:-1]]
    left, right = rects[0][0], rects[-1][1]
    virtual = needed - matched if needed else 0
    if len(rects) != len(kinds):
        return (99, 99), {}
    cluster = _RECON_CLUSTER_SP * sp
    strong = [
        c.x for c in cands
        if c.score >= _HOMR_SEG_BOOST_SCORE and left < c.x < right - cluster
        and not (evidence.lead_x is not None and c.x <= evidence.lead_x + _RECON_CONFIRMED_TOL_PX)
        and not (evidence.trail_x is not None and c.x >= evidence.trail_x - _RECON_CONFIRMED_TOL_PX)
    ]
    unused = [x for x in strong if not any(abs(x - b) <= cluster for b in chosen)]
    clusters = 0
    last: float | None = None
    for x in sorted(unused):
        if last is None or x - last > cluster:
            clusters += 1
        last = x
    content = 0
    allowed = True
    for index, ((x0, x1), kind) in enumerate(zip(rects, kinds)):
        margin = _RECON_HEAD_MARGIN_SP * sp
        heads = sum(1 for x in evidence.head_xs if x0 + margin < x < x1 - margin)
        bar_inside = any(x0 < 0.5 * (a + b) <= x1 for a, b in evidence.bars)
        # Only contradictions that are hard to get by accident count: two or more noteheads inside a rest,
        # or an H-bar inside something that is not a multirest.
        if kind in ("mr", "gap"):
            content += 1 if heads >= 2 else 0
            if kind == "gap" and (heads or not bar_inside):
                allowed = False  # a printed multirest without an XML measure: bare bar, nothing else
            if need_bar is not None and need_bar[index] and not bar_inside:
                allowed = False  # a fold the XML markers did not give needs its H-bar on the page
        elif kind == "rest":
            content += (1 if heads >= 2 else 0) + (1 if bar_inside else 0)
        else:
            content += 1 if bar_inside else 0
    if not allowed:
        return (99, 99), {}
    open_ends = virtual + clusters
    return (open_ends + _RECON_CONTENT_WEIGHT * content, open_ends), {"virtual": virtual, "unused": clusters}


def _place_missing_barlines_by_heads(
    result: tuple[list[tuple[float, float]], int, int],
    cands: list[_BarlineCandidate],
    slots: list[_PrintedSlot],
    system: list[ET.Element],
    seg: dict[str, Any],
    staff: _StaffGeometry,
) -> tuple[list[tuple[float, float]], int, int]:
    """Re-place the boundaries the DP had to invent, using homr's noteheads and the XML's note counts.

    Every notehead of a measure lies between its two barlines, in order. So when the heads between two
    detected barlines add up to several XML measures, the missing barline sits between the last head of
    one measure and the first head of the next, about one bar-to-note distance before that first head.
    The result comes back unchanged when homr's head count and the XML's pitched-note count disagree on
    the line, or when no way of cutting the slots fits the head counts exactly.
    """
    rects, matched, needed = result
    slot_count = len(rects)
    if needed == 0 or matched >= needed or slot_count != len(slots):
        return result
    sp = staff.staff_space
    inner = [right for _, right in rects[:-1]]
    is_real = [any(abs(x - c.x) < _RECON_CONFIRMED_TOL_PX for c in cands) for x in inner]
    if all(is_real):
        return result
    left, right = rects[0][0], rects[-1][1]
    edges = [left] + [x for x, real in zip(inner, is_real) if real] + [right]
    interval_count = len(edges) - 1
    boxes: list[tuple[float, float]] = []
    for head in seg["heads"]:
        top = staff.top_y(head["x"])
        if (
            top - _RECON_HEADS_WINDOW_SP * sp <= head["y"] <= top + staff.staff_height + _RECON_HEADS_WINDOW_SP * sp
            and left <= head["x"] <= right
        ):
            boxes.append((head["x"], head["w"]))
    boxes.sort()
    counts: list[int] = []
    index = 0
    for slot in slots:
        counts.append(sum(
            1
            for measure in system[index: index + slot.member_count]
            for note in measure
            if _local_name(note) == "note" and any(_local_name(item) in ("pitch", "unpitched") for item in note)
        ))
        index += slot.member_count
    heads_in = [
        sum(1 for x, _ in boxes if edges[i] < x <= edges[i + 1]) for i in range(interval_count)
    ]
    if sum(heads_in) != sum(counts):
        return result

    # Cut the slots into one consecutive group per interval so that every group's XML note count equals
    # the heads inside its interval.
    infinity = 10 ** 9
    best = [[infinity] * (slot_count + 1) for _ in range(interval_count + 1)]
    back = [[0] * (slot_count + 1) for _ in range(interval_count + 1)]
    best[0][0] = 0
    prefix = [0]
    for count in counts:
        prefix.append(prefix[-1] + count)
    for i in range(1, interval_count + 1):
        for j in range(i, slot_count + 1):
            for t in range(i - 1, j):
                if best[i - 1][t] >= infinity:
                    continue
                value = best[i - 1][t] + abs(heads_in[i - 1] - (prefix[j] - prefix[t]))
                if value < best[i][j]:
                    best[i][j] = value
                    back[i][j] = t
    if best[interval_count][slot_count] != 0:
        return result
    cuts: list[tuple[int, int]] = []
    j = slot_count
    for i in range(interval_count, 0, -1):
        cuts.append((back[i][j], j))
        j = back[i][j]
    cuts.reverse()

    new_inner: list[float] = []
    for i, (first_slot, end_slot) in enumerate(cuts):
        x0, x1 = edges[i], edges[i + 1]
        heads = [(x, w) for x, w in boxes if x0 < x <= x1]
        done = 0
        old_virtual = [x for x, real in zip(inner, is_real) if not real and x0 < x < x1]
        for slot_index in range(first_slot, end_slot - 1):
            done += counts[slot_index]
            if done < len(heads):
                next_x, next_w = heads[done]
                x = next_x - next_w / 2 - _HEAD_BARLINE_GAP_SP * sp
                if done > 0:
                    previous_x, previous_w = heads[done - 1]
                    x = max(x, previous_x + previous_w / 2 + _HEAD_BARLINE_AFTER_HEAD_SP * sp)
                x = min(max(x, x0 + _HEAD_BARLINE_EDGE_PX), x1 - _HEAD_BARLINE_EDGE_PX)
            else:
                # Nothing but rests after this boundary: keep the DP's spot, past the last head.
                x = old_virtual[0] if old_virtual else 0.5 * (x0 + x1)
                if heads:
                    x = max(x, heads[-1][0] + heads[-1][1] / 2 + _HEAD_BARLINE_GAP_SP * sp)
                x = min(x, x1 - _HEAD_BARLINE_EDGE_PX)
            new_inner.append(x)
        if i < interval_count - 1:
            new_inner.append(x1)
    if len(new_inner) != slot_count - 1 or any(
        b <= a for a, b in zip([left] + new_inner, new_inner + [right])
    ):
        return result
    bounds = [left] + new_inner + [right]
    return [(bounds[i], bounds[i + 1]) for i in range(slot_count)], matched, needed


def _recon_drop_hypotheses(groups: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Readings where one rest-only slot is not printed on this line and shares a neighbouring note slot.

    The earlier neighbour is tried before the later one, and only the first neighbour that holds notes is used.
    """
    hypotheses: list[list[dict[str, Any]]] = []
    for index, group in enumerate(groups):
        if group["kind"] not in ("rest", "mr"):
            continue
        for neighbour in (index - 1, index + 1):
            if 0 <= neighbour < len(groups) and groups[neighbour]["kind"] == "note":
                new = [dict(g, units=list(g["units"])) for g in groups]
                if neighbour < index:
                    new[neighbour]["units"] = new[neighbour]["units"] + new[index]["units"]
                else:
                    new[neighbour]["units"] = new[index]["units"] + new[neighbour]["units"]
                new[neighbour]["absorbed"] = True
                del new[index]
                hypotheses.append(new)
                break
    return hypotheses


def _recon_gap_hypotheses(
    units: list[dict[str, Any]], groups: list[dict[str, Any]]
) -> list[list[dict[str, Any]]]:
    """Readings with one printed multirest slot that has no XML measure, inserted at every position.

    The slot owns no measures (so it gets no rectangle) except the empty ones that rode on the group after it.
    """
    hypotheses: list[list[dict[str, Any]]] = []
    for position in range(len(groups) + 1):
        new = [dict(g, units=list(g["units"])) for g in groups]
        gap: dict[str, Any] = {"units": [], "kind": "gap", "extra_members": []}
        if position < len(new) and units[new[position]["units"][0]]["lead"]:
            gap["extra_members"] = list(units[new[position]["units"][0]]["lead"])
            new[position]["skip_lead"] = True
        new.insert(position, gap)
        hypotheses.append(new)
    return hypotheses


def _reconcile_system_slots(
    page: _GrayscalePage,
    staff: _StaffGeometry,
    candidates: list[_BarlineCandidate],
    slots: list[_PrintedSlot],
    weights: list[float],
    base: tuple[list[tuple[float, float]], int, int],
    *,
    system: list[ET.Element],
    start_divisions: int,
    start_fifths: int,
    fifths: int,
    has_time: bool,
    seg: dict[str, Any],
    job: ProcessingJob | None = None,
) -> tuple[tuple[list[tuple[float, float]], int, int], list[_PrintedSlot], list[float]]:
    """Re-read how the system's XML measures sit on its printed slots, using the page and homr's boxes.

    ``base`` is the DP's answer for the slots the XML markers gave. The XML and the print can disagree:
    a run of whole rests may be printed as one multirest. Each reading is a hypothesis; the unchanged DP
    runs for it and ``_recon_judge`` scores the result. A reading replaces the base only when its
    contradiction score drops strictly and the barline mismatch does not rise. Nothing is mutated: the
    chosen ``(result, slots, weights)`` comes back, the base's own when nothing beats it.
    """
    sp = staff.staff_space
    dp_base = base
    base = _place_missing_barlines_by_heads(base, candidates, slots, system, seg, staff)
    units = _recon_build_units(system)
    if not units:
        return base, slots, weights

    head_xs: list[float] = []
    for head in seg["heads"]:
        top = staff.top_y(head["x"])
        if (
            top - _RECON_HEADS_WINDOW_SP * sp <= head["y"] <= top + staff.staff_height + _RECON_HEADS_WINDOW_SP * sp
            and staff.staff_left <= head["x"] <= staff.staff_right + sp
        ):
            head_xs.append(head["x"])
    head_xs.sort()
    bars = [
        (a, b) for a, b in _detect_multirest_bars(page, staff)
        if not any(a <= x <= b for x in head_xs)
    ]

    cluster = _RECON_CLUSTER_SP * sp
    strong_sorted = sorted(c.x for c in candidates if c.score >= _HOMR_SEG_BOOST_SCORE)
    # A leading start-repeat: a confirmed barline with nothing before it on the line.
    lead_x: float | None = None
    first = units[0]
    first_forward = any(_recon_barline_flags(system[j])[2] for j in first["lead"] + [first["i"]])
    if strong_sorted:
        x = strong_sorted[0]
        nothing_before = not any(h < x for h in head_xs) and not any(a < x for a, _ in bars)
        first_marked = _measure_multirest_count(system[first["i"]]) > 1
        if nothing_before and (first["kind"] == "note" or first_forward or first_marked):
            lead_x = x + cluster  # also covers the second stroke of the repeat sign
    # A closing barline followed only by a courtesy signature.
    trail_x: float | None = None
    if strong_sorted:
        x = strong_sorted[-1]
        nothing_after = not any(h > x for h in head_xs) and not any(a > x for a, _ in bars)
        # A last measure with notes or a multirest would have to show them after x; only a lone whole rest
        # can hide there, and it needs a measure's width to do so.
        last_marked = slots[-1].member_count > 1 or _measure_multirest_count(system[units[-1]["i"]]) > 1
        if nothing_after and x < staff.staff_right - cluster and (
            units[-1]["kind"] == "note"
            or last_marked
            or staff.staff_right - x < _RECON_END_DISTANCE_SP * sp
        ):
            trail_x = x - cluster
    evidence = _ReconEvidence(sp, head_xs, bars, lead_x, trail_x)

    # The kinds of the slots the XML markers gave.
    base_kinds: list[str] = []
    index = 0
    for slot in slots:
        classes = [_recon_measure_class(m) for m in system[index: index + slot.member_count]]
        index += slot.member_count
        if (slot.member_count > 1 and all(c in ("rest1", "rests", "empty") for c in classes)) or (
            slot.member_count == 1
            and classes[0] == "rest1"
            and _measure_multirest_count(system[index - 1]) > 1
        ):
            base_kinds.append("mr")
        elif all(c in ("rest1", "rests") for c in classes):
            base_kinds.append("rest")
        elif all(c == "empty" for c in classes):
            base_kinds.append("empty")
        else:
            base_kinds.append("note")
    has_empty = "empty" in base_kinds
    base_score, _ = _recon_judge(
        base, candidates, ["rest" if k == "empty" else k for k in base_kinds], evidence
    )
    if base_score[0] == 0 and not has_empty:
        return base, slots, weights
    if has_empty:
        base_score = (base_score[0] + 1, base_score[1] + 1)  # an empty measure owning a slot is itself a mismatch

    # Alternatives may lean on confirmed barlines and on what the base already used, nothing weaker.
    base_chosen = [right for _, right in dp_base[0][:-1]]
    alt_cands = [
        c for c in candidates
        if not (lead_x is not None and c.x <= lead_x + _RECON_CONFIRMED_TOL_PX)
        and not (trail_x is not None and c.x >= trail_x - _RECON_CONFIRMED_TOL_PX
                 and c.x < staff.staff_right - cluster)
        and (c.score >= _HOMR_SEG_BOOST_SCORE
             or any(abs(c.x - b) < _RECON_CONFIRMED_TOL_PX for b in base_chosen)
             or c.x >= staff.staff_right - cluster)
    ]
    base_folds: set[frozenset[int]] = set()
    index = 0
    for slot in slots:
        if slot.member_count > 1:
            base_folds.add(frozenset(range(index, index + slot.member_count)))
        index += slot.member_count

    info = _recon_measure_info(system, start_divisions, start_fifths)
    tried: list[tuple[Any, ...]] = []

    def try_hypothesis(groups: list[dict[str, Any]], tag: str) -> None:
        new_slots, new_weights = _recon_make_slots(units, groups, info)
        result = _align_system_dp(
            page, staff, alt_cands, new_slots, new_weights, fifths, has_time, job=job
        )
        result = _place_missing_barlines_by_heads(result, alt_cands, new_slots, system, seg, staff)
        need_bar = [
            group["kind"] == "mr"
            and len(group["units"]) > 1
            and frozenset(_recon_group_members(units, group)) not in base_folds
            for group in groups
        ]
        score, stats = _recon_judge(result, alt_cands, [g["kind"] for g in groups], evidence, need_bar)
        if tag == "drop" and len(result[0]) == len(groups):
            # The dropped rest must not be printed here: no H-bar may sit in the slot that absorbed it.
            for (x0, x1), group in zip(result[0], groups):
                if group.get("absorbed") and any(x0 < 0.5 * (a + b) <= x1 for a, b in evidence.bars):
                    score = (99, 99)
        rank = _RECON_TIER_RANK[tag]
        tried.append(((score[0], rank, score[1]), len(tried), tag, groups, new_slots, new_weights, result, stats))

    for groups in _recon_fold_hypotheses(system, units):
        try_hypothesis(groups, "fold")
    if tried and min(tried)[0][0] != 0:
        best_fold = min(tried)
        # Fewer barlines than measures: some rest-only XML slot is not printed on this line.
        if best_fold[7].get("virtual", 0) >= 1:
            for groups in _recon_drop_hypotheses(best_fold[3]):
                try_hypothesis(groups, "drop")
        # More confirmed barlines than measures: a printed multirest has no XML measure.
        if bars and best_fold[7].get("unused", 0) >= 1:
            for groups in _recon_gap_hypotheses(units, best_fold[3]):
                try_hypothesis(groups, "gap")
    if not tried:
        return base, slots, weights
    best = min(tried)
    if best[0][0] >= base_score[0] or best[0][2] > base_score[1]:
        return base, slots, weights
    return best[6], best[4], best[5]


def _rect_run_lengths(rects: list[dict[str, float]]) -> list[int]:
    """Return consecutive identical-rect group sizes matching songParser's 1e-6 rule."""
    tol = 1e-6
    runs: list[int] = []
    prev: dict[str, float] | None = None
    for rect in rects:
        if (
            prev is not None
            and abs(rect["x"] - prev["x"]) <= tol
            and abs(rect["y"] - prev["y"]) <= tol
            and abs(rect["width"] - prev["width"]) <= tol
            and abs(rect["height"] - prev["height"]) <= tol
        ):
            runs[-1] += 1
        else:
            runs.append(1)
            prev = rect
    return runs


def align_measure_map_to_barlines(
    pages: list[list[list[ET.Element]]],
    staff_box_pages: list[list[dict[str, float]]],
    page_files: list[Path | None],
    *,
    page_sizes: list[tuple[int, int]] | None = None,
    job: ProcessingJob | None = None,
    preserve_rects_by_system: dict[tuple[int, int], list[dict[str, float]]] | None = None,
) -> tuple[dict[str, Any], dict[str, int]] | None:
    """Build a barline-aligned measure-map payload from rendered score PNGs.

    Decodes one page at a time, honours ``job.cancelled`` between pages/systems,
    and returns ``(payload, stats)`` when enough barlines align cleanly, or
    ``None`` when page images are unavailable/unusable so callers can fall back
    to ``homr-staff-boxes``.
    """
    if not pages or len(page_files) < len(pages):
        return None
    if not any(path is not None and path.is_file() for path in page_files[: len(pages)]):
        return None

    page_entries: list[dict[str, Any]] = []
    measures: list[dict[str, Any]] = []
    system_meta: list[dict[str, Any]] = []
    sequence_index = 0
    running_divisions = 1
    running_fifths = 0
    total_matched = 0
    total_needed = 0
    aligned_systems = 0
    total_systems = 0

    for page_index, systems in enumerate(pages):
        if job is not None and job.cancelled.is_set():
            raise ProcessingCancelled("辨識已取消")
        boxes = staff_box_pages[page_index] if page_index < len(staff_box_pages) else []
        if len(boxes) != len(systems):
            raise RuntimeError("homr 的五線譜位置與辨識結果不一致")
        page_path = page_files[page_index]
        gray = _load_grayscale_page(page_path) if page_path is not None else None
        if gray is not None:
            pw, ph = gray.width, gray.height
        elif page_path is not None and page_path.is_file():
            pw, ph = png_size(page_path)
        elif page_sizes is not None and page_index < len(page_sizes):
            pw, ph = page_sizes[page_index]
        else:
            pw, ph = (1, 1)
        page_entries.append({"pageIndex": page_index, "width": pw, "height": ph})
        seg = _load_homr_segmentation(page_path) if gray is not None and page_path is not None else None

        for sys_index, (system, box) in enumerate(zip(systems, boxes)):
            if job is not None and job.cancelled.is_set():
                raise ProcessingCancelled("辨識已取消")
            total_systems += 1
            start_divisions, start_fifths = running_divisions, running_fifths
            slots, weights, sys_fifths, sys_has_time, running_divisions, running_fifths = (
                group_system_printed_slots(system, running_divisions, running_fifths)
            )
            band = max(0.0, box["bottom"] - box["top"])
            pad_top = max(0.0, box["top"] - band * 0.8)
            pad_bot = min(1.0, box["bottom"] + band * 0.8)
            saved_staff_box = {
                "left": box["left"],
                "right": box["right"],
                "top": box["top"],
                "bottom": box["bottom"],
            }

            staff: _StaffGeometry | None = None
            if gray is not None:
                staff = _locate_staff_lines(
                    gray,
                    int(box["left"] * pw),
                    int(box["right"] * pw),
                    int(pad_top * ph),
                    int(pad_bot * ph),
                    max(8.0, band * ph),
                )

            slot_xs: list[tuple[float, float]] | None = None
            matched = 0
            needed = max(0, len(slots) - 1)
            sys_aligned = False
            if gray is not None and staff is not None:
                candidates = _detect_barline_candidates(gray, staff)
                dp_staff = staff
                if seg is not None:
                    candidates, seg_right = _apply_homr_segmentation(candidates, staff, seg)
                    if seg_right is not None:
                        dp_staff = _StaffGeometry(
                            staff.anchors, staff.staff_space, staff.staff_left, seg_right, staff.ink_threshold
                        )
                slot_xs, matched, needed = _align_system_dp(
                    gray, dp_staff, candidates, slots, weights, sys_fifths, sys_has_time, job=job
                )
                if seg is not None:
                    (slot_xs, matched, needed), slots, weights = _reconcile_system_slots(
                        gray, dp_staff, candidates, slots, weights, (slot_xs, matched, needed),
                        system=system, start_divisions=start_divisions, start_fifths=start_fifths,
                        fifths=sys_fifths, has_time=sys_has_time, seg=seg, job=job,
                    )
                sys_aligned = needed == 0 or matched * 2 >= needed

            if sys_aligned and gray is not None and staff is not None and slot_xs is not None:
                aligned_systems += 1
                total_matched += matched
                total_needed += needed

                mid_x = 0.5 * (staff.staff_left + staff.staff_right)
                yt_mid = staff.top_y(mid_x)
                pad_y = staff.staff_height * 0.72
                top_frac = max(0.0, (yt_mid - pad_y) / ph)
                bot_frac = min(1.0, (yt_mid + staff.staff_height + pad_y) / ph)
                rect_y = top_frac
                rect_h = max(0.001, bot_frac - top_frac)
                saved_staff_box = {
                    "left": max(0.0, staff.staff_left / pw),
                    "right": min(1.0, staff.staff_right / pw),
                    "top": max(0.0, yt_mid / ph),
                    "bottom": min(1.0, (yt_mid + staff.staff_height) / ph),
                }
                for slot, (sx0, sx1) in zip(slots, slot_xs):
                    rx = max(0.0, min(0.999, sx0 / pw))
                    rw = max(0.001, min(1.0 - rx, (sx1 - sx0) / pw))
                    for _ in range(slot.member_count):
                        measures.append({
                            "pageIndex": page_index,
                            "sequenceIndex": sequence_index,
                            "rect": {"x": rx, "y": rect_y, "width": rw, "height": rect_h},
                        })
                        sequence_index += 1
                system_meta.append({
                    "pageIndex": page_index,
                    "aligned": True,
                    "matchedBarlines": matched,
                    "neededBarlines": needed,
                    "staffBox": saved_staff_box,
                })
            else:
                preserved = (
                    preserve_rects_by_system.get((page_index, sys_index))
                    if preserve_rects_by_system
                    else None
                )
                expected_runs = [slot.member_count for slot in slots if slot.member_count]
                if preserved is not None and _rect_run_lengths(preserved) == expected_runs:
                    aligned_systems += 1
                    for rect in preserved:
                        measures.append({
                            "pageIndex": page_index,
                            "sequenceIndex": sequence_index,
                            "rect": dict(rect),
                        })
                        sequence_index += 1
                    system_meta.append({
                        "pageIndex": page_index,
                        "aligned": True,
                        "matchedBarlines": 0,
                        "neededBarlines": needed,
                        "staffBox": saved_staff_box,
                    })
                    continue

                total_needed += needed
                span = max(0.001, box["right"] - box["left"])
                staff_space = (band * ph / pw / 4.0) if (pw > 0 and ph > 0) else 0.0
                inset = staff_space * (5.0 + min(7, abs(sys_fifths)) + (2.5 if sys_has_time else 0.0))
                if not (0.0 < inset < span * 0.5):
                    inset = 0.0
                cursor = box["left"] + inset
                music_span = max(0.001, span - inset)
                rect_h = max(0.001, pad_bot - pad_top)
                for idx, (slot, weight) in enumerate(zip(slots, weights)):
                    rw = (box["right"] - cursor) if idx == len(slots) - 1 else (music_span * weight)
                    rw = max(0.001, rw)
                    for _ in range(slot.member_count):
                        measures.append({
                            "pageIndex": page_index,
                            "sequenceIndex": sequence_index,
                            "rect": {"x": cursor, "y": pad_top, "width": rw, "height": rect_h},
                        })
                        sequence_index += 1
                    cursor += rw
                system_meta.append({
                    "pageIndex": page_index,
                    "aligned": False,
                    "matchedBarlines": matched,
                    "neededBarlines": needed,
                    "staffBox": saved_staff_box,
                })

        # Release decoded page pixels before moving to the next page.
        gray = None

    if not measures or aligned_systems == 0:
        return None
    if total_needed > 0 and total_matched * 2 < total_needed:
        return None

    payload = {
        "schemaVersion": 1,
        "source": BARLINE_MAP_SOURCE,
        "pages": page_entries,
        "systems": system_meta,
        "measures": measures,
    }
    stats = {
        "matched": total_matched,
        "needed": total_needed,
        "alignedSystems": aligned_systems,
        "totalSystems": total_systems,
    }
    return payload, stats


def build_homr_measure_map(
    pages: list[list[list[ET.Element]]],
    staff_box_pages: list[list[dict[str, float]]],
    page_sizes: list[tuple[int, int]],
    output_path: Path,
    page_files: list[Path] | None = None,
    *,
    job: ProcessingJob | None = None,
) -> str:
    """Turn homr's staff boxes into one clickable rectangle per measure.

    When ``page_files`` are provided, locate the real five-line staves and snap
    interior measure boundaries to detected barlines via DP. Fall back to the
    proportional ``homr-staff-boxes`` split when page images are unavailable or
    no barlines can be located.
    """
    if page_files is not None:
        aligned = align_measure_map_to_barlines(
            pages, staff_box_pages, list(page_files), page_sizes=page_sizes, job=job
        )
        if aligned is not None:
            payload, _ = aligned
            atomic_json(output_path, payload)
            return output_path.name

    measures: list[dict[str, Any]] = []
    page_entries: list[dict[str, Any]] = []
    sequence_index = 0
    for page_index, systems in enumerate(pages):
        width, height = page_sizes[page_index] if page_index < len(page_sizes) else (1, 1)
        page_entries.append({"pageIndex": page_index, "width": width, "height": height})
        boxes = staff_box_pages[page_index] if page_index < len(staff_box_pages) else []
        if len(boxes) != len(systems):
            # A mismatch means the staff detector and the transcriber disagree
            # about this page, so any mapping would drift. Give up rather than
            # highlight the wrong line.
            raise RuntimeError("homr 的五線譜位置與辨識結果不一致")
        for system, box in zip(systems, boxes):
            weights = [measure_layout_weight(measure) for measure in system]
            total = sum(weights) or float(len(system) or 1)
            band = max(0.0, box["bottom"] - box["top"])
            top = max(0.0, box["top"] - band * .8)
            bottom = min(1.0, box["bottom"] + band * .8)
            span = max(.001, box["right"] - box["left"])
            offset = box["left"]
            for weight in weights:
                measure_width = span * weight / total
                measures.append({
                    "pageIndex": page_index,
                    "sequenceIndex": sequence_index,
                    "rect": {
                        "x": offset,
                        "y": top,
                        "width": measure_width,
                        "height": max(.001, bottom - top),
                    },
                })
                sequence_index += 1
                offset += measure_width
    if not measures:
        raise RuntimeError("homr 沒有可用的小節座標")
    atomic_json(output_path, {
        "schemaVersion": 1,
        "source": "homr-staff-boxes",
        "pages": page_entries,
        "measures": measures,
    })
    return output_path.name


def png_size(path: Path) -> tuple[int, int]:
    """Read a PNG's pixel size from its IHDR chunk."""
    with path.open("rb") as handle:
        header = handle.read(24)
    if len(header) < 24 or header[:8] != b"\x89PNG\r\n\x1a\n":
        return (1, 1)
    return (int.from_bytes(header[16:20], "big"), int.from_bytes(header[20:24], "big"))


def run_homr(
    project: Path,
    page_files: list[Path],
    stem: str,
    *,
    job: ProcessingJob | None = None,
    timeout_seconds: int = MAX_HOMR_PAGE_SECONDS,
) -> tuple[str, str | None]:
    """Transcribe every rendered page with homr and build the measure map."""
    ensure_homr_ready()
    if not HOMR.is_file():
        raise RuntimeError("找不到 homr，請確認辨識引擎已安裝")
    if not page_files:
        raise RuntimeError("沒有可辨識的樂譜頁面")
    work_dir = project / f"{stem}-homr"
    if work_dir.is_dir():
        shutil.rmtree(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)

    page_xml_paths: list[Path] = []
    staff_box_pages: list[list[dict[str, float]]] = []
    page_sizes: list[tuple[int, int]] = []
    log_lines: list[str] = []
    for index, page_file in enumerate(page_files):
        if job is not None and job.cancelled.is_set():
            raise ProcessingCancelled("辨識已取消")
        target = work_dir / f"page-{index + 1:03d}.png"
        shutil.copyfile(page_file, target)
        music_xml, staff_txt = run_homr_page(target, job, timeout_seconds)
        page_xml_paths.append(music_xml)
        staff_box_pages.append(
            parse_staff_boxes(staff_txt.read_text(encoding="utf-8")) if staff_txt.is_file() else []
        )
        page_sizes.append(png_size(target))
        # Beside the original page, where build_homr_measure_map looks for it.
        segmented = run_homr_segmentation(page_file, job, timeout_seconds)
        log_lines.append(
            f"page {index + 1}: {music_xml.name}; segmentation: {'ok' if segmented else 'skipped'}"
        )

    output_xml_name = f"{stem}.musicxml"
    _, pages = merge_homr_pages(page_xml_paths, project / output_xml_name)
    log_path = project / f"{stem}-homr.log"
    log_path.write_text("\n".join(log_lines) + "\n", encoding="utf-8")
    ensure_shared_output_mode(log_path)

    try:
        measure_map = build_homr_measure_map(
            pages, staff_box_pages, page_sizes, project / "measure-map.json",
            page_files=page_files, job=job,
        )
    except ProcessingCancelled:
        raise
    except (RuntimeError, OSError):
        # The score still plays without a map; the player falls back to the
        # layout hints in the merged MusicXML.
        measure_map = None
    return output_xml_name, measure_map


# ---------------------------------------------------------------------------
# A PDF made by a notation program still holds the notes themselves, as
# characters of a music font and as lines.  Such a part is read from the PDF
# (read_vector_part.py); only a scan has to be recognized from its pictures.
# The reader needs packages the service's own Python does not have.  They live
# in an environment of their own beside the installation, whose name changes
# with what the reader needs: a release finds the one it was tested with, and
# an older release still finds its own.
# ---------------------------------------------------------------------------
PDF_READER_SCRIPT = Path(__file__).resolve().parent / "read_vector_part.py"
PDF_READER_RUNTIME = "pdf-reader-1"
PDF_READER_PART_NAMES = {"clarinet3": "Clarinet 3", "cello": "Cello"}


def pdf_reader_python() -> Path | None:
    """The Python that reads drawn parts; None where it is not installed, and every part is recognized."""
    override = os.environ.get("CLARINET_PDF_READER")
    beside = ROOT.parent / PDF_READER_RUNTIME / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    python = Path(override) if override else beside
    return python if python.is_file() else None


# A small process-local cache for parts imported before the reader saved glyph geometry.
# Never replace the library file: backup, score editing and raw GET must agree byte for byte.
_GEOMETRY_READER = threading.BoundedSemaphore(1)


@functools.lru_cache(maxsize=24)
def _read_note_geometry(python: Path, pdf: Path, identity: tuple[int, int]) -> dict:
    with _GEOMETRY_READER, tempfile.TemporaryDirectory(prefix="note-geometry-") as folder:
        subprocess.run([str(python), "-B", "-X", "utf8", str(PDF_READER_SCRIPT), str(pdf), folder, "--map-only"],
                       capture_output=True, check=True, timeout=MAX_PDF_READER_SECONDS)
        return json.loads((Path(folder) / "measure-map.json").read_bytes())


def map_with_note_geometry(path: Path) -> dict | None:
    """Only add positions where the freshly read page and saved bar still agree."""
    try:
        saved = json.loads(path.read_bytes())
        if saved.get("source") != "pdf-vector-v1" or saved.get("noteGeometryVersion") == 2:
            return None
        python = pdf_reader_python()
        pdf = path.with_name("clarinet3-original.pdf")
        if not python or pdf.resolve().parent != path.parent or not pdf.is_file():
            return None
        stat = pdf.stat()
        fresh = _read_note_geometry(python, pdf, (stat.st_mtime_ns, stat.st_size))
        if saved["pages"] != fresh["pages"] or len(saved["measures"]) != len(fresh["measures"]):
            return None
        for before, after in zip(saved["measures"], fresh["measures"]):
            before.pop("noteStops", None)
            if all(before[key] == after[key] for key in ("sequenceIndex", "pageIndex", "rect")) and after.get("noteStops"):
                before["noteStops"] = after["noteStops"]
        return saved
    except (OSError, ValueError, TypeError, AttributeError, KeyError, subprocess.SubprocessError):
        return None


def replace_together(made: dict[Path, Path], spare: Path) -> None:
    """Put every new file in its place, or leave all the old ones: notes and measure boxes belong together."""
    replaced: list[tuple[Path, Path]] = []
    try:
        for number, (path, target) in enumerate(made.items()):
            before = spare / f"before-{number}"
            if target.is_file():
                shutil.copyfile(target, before)
            replace_when_unread(path, target)
            replaced.append((before, target))
    except OSError:
        for before, target in reversed(replaced):
            if before.is_file():
                replace_when_unread(before, target)
            else:
                target.unlink(missing_ok=True)
        raise


def read_drawn_part(
    project: Path,
    part_pdf: Path,
    stem: str,
    *,
    title: str,
    instrument_id: str,
    job: ProcessingJob | None = None,
) -> tuple[str, str] | None:
    """The part's notes and measure boxes from the PDF itself; None when its pages have to be recognized.

    Nothing that goes wrong in here may cost the song: whatever the reader
    said or died of goes to <stem>-reader.log, and the recognizer takes over.
    Only a cancelled job is passed on.
    """
    python = pdf_reader_python()
    if python is None:
        return None
    said: Any = {}
    read: tuple[str, str] | None = None
    try:
        with tempfile.TemporaryDirectory(prefix="reading-", dir=project, ignore_cleanup_errors=True) as folder:
            command = [
                str(python), "-B", "-X", "utf8", str(PDF_READER_SCRIPT), str(part_pdf), folder,
                f"--title={title}", f"--part-name={PDF_READER_PART_NAMES[instrument_id]}",
            ]
            if job is None:
                completed = subprocess.run(command, capture_output=True, text=True, timeout=MAX_PDF_READER_SECONDS)
            else:
                completed = run_managed_process(command, job, timeout_seconds=MAX_PDF_READER_SECONDS)
            if completed.returncode != 0:
                raise RuntimeError((completed.stderr or "").strip()[-2000:] or f"exit code {completed.returncode}")
            said = json.loads((completed.stdout.strip().splitlines() or [""])[-1])
            if said["kind"] == "vector":
                made = {Path(folder) / "part.musicxml": project / f"{stem}.musicxml",
                        Path(folder) / "measure-map.json": project / "measure-map.json"}
                if not all(path.is_file() for path in made):
                    raise RuntimeError("the reader wrote no score")
                replace_together(made, Path(folder))
                for target in made.values():
                    ensure_shared_output_mode(target)
                read = f"{stem}.musicxml", "measure-map.json"
    except ProcessingCancelled:
        raise
    except Exception as error:
        said = {"error": f"{type(error).__name__}: {error}"}
    try:
        log_path = project / f"{stem}-reader.log"
        log_path.write_text(json.dumps(said, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        ensure_shared_output_mode(log_path)
    except OSError:
        pass  # the score matters, not its log
    return read


def process_song(project: Path, job: ProcessingJob | None = None) -> None:
    try:
        if job is not None and job.cancelled.is_set():
            raise ProcessingCancelled("辨識已取消")
        if pdf_reader_python() is None:
            ensure_homr_ready()  # run_homr asks again: a part that is only read needs no recognizer
        manifest = save_manifest(project, status="rendering", statusText="正在準備原始譜面…", error=None)
        part_pdf = _nullable_str(manifest.get("partPdf")) or _nullable_str(manifest.get("pdf"))
        if not part_pdf:
            part_pdf = normalize_manifest(project, manifest)["partPdf"]
        instrument_id = song_instrument_id(manifest)
        if not part_pdf:
            raise RuntimeError(with_part("找不到{part}分部譜 PDF", instrument_id))
        part_pages = render_pdf(project / part_pdf, project / "pages")
        if job is not None and job.cancelled.is_set():
            raise ProcessingCancelled("辨識已取消")
        save_manifest(project, pageUrls=part_pages, status="recognizing", statusText=with_part("正在辨識{part}音符…", instrument_id))
        page_files = ordered_page_files(project / "pages")
        music_xml, measure_map = read_drawn_part(
            project, project / part_pdf, "clarinet3",
            title=normalize_manifest(project, manifest)["title"], instrument_id=instrument_id, job=job,
        ) or run_homr(project, page_files, "clarinet3", job=job)
        if job is not None and job.cancelled.is_set():
            raise ProcessingCancelled("辨識已取消")

        updates: dict[str, Any] = {
            "musicXml": music_xml,
            "measureMap": measure_map,
            "status": "review",
            "statusText": COMPLETED_STATUS_TEXT,
            "error": None,
        }
        save_manifest(project, **updates)
    except ProcessingCancelled:
        if project.is_dir() and (project / "manifest.json").is_file():
            save_manifest(project, status="cancelled", statusText="辨識已取消，可重新辨識或刪除", error=None)
    except Exception as error:
        if project.is_dir() and (project / "manifest.json").is_file():
            save_manifest(project, status="error", statusText="處理失敗", error=str(error))


def start_song_processing(project: Path) -> ProcessingJob:
    song_id = project.name

    def worker() -> None:
        acquired = False
        try:
            while not job.cancelled.is_set():
                acquired = RECOGNITION_SLOT.acquire(timeout=.1)
                if acquired:
                    break
            if job.cancelled.is_set():
                if (project / "manifest.json").is_file():
                    save_manifest(project, status="cancelled", statusText="辨識已取消，可重新辨識或刪除", error=None)
                return
            process_song(project, job)
        finally:
            if acquired:
                RECOGNITION_SLOT.release()
            with PROCESSING_JOBS_LOCK:
                if PROCESSING_JOBS.get(song_id) is job:
                    PROCESSING_JOBS.pop(song_id, None)

    with PROCESSING_JOBS_LOCK:
        if song_id in PROCESSING_JOBS:
            raise RuntimeError("曲目仍在處理中")
        job = ProcessingJob(song_id)
        PROCESSING_JOBS[song_id] = job
        job.thread = threading.Thread(target=worker, name=f"score-{song_id}", daemon=True)
        try:
            job.thread.start()
        except BaseException:
            PROCESSING_JOBS.pop(song_id, None)
            raise
    return job


def queue_song_processing(project: Path, **updates: Any) -> dict[str, Any]:
    """Mark a song as waiting and start its job, both or neither.

    The song's last job may have written its final status and still be on its way out: that one is waited
    for. Marking the song first would leave it waiting for a job that never comes. Another request may have
    started, or even finished, a recognition meanwhile, so whether this one is still wanted is decided last.
    """
    with PROCESSING_JOBS_LOCK:
        ending = PROCESSING_JOBS.get(project.name)
    if ending is not None and ending.thread is not None:
        ending.thread.join(JOB_STOP_WAIT_SECONDS)
    with MANIFEST_LOCK:
        with PROCESSING_JOBS_LOCK:
            if project.name in PROCESSING_JOBS:
                raise RuntimeError("曲目仍在處理中，請稍後再試")
        previous = load_manifest(project)
        if previous.get("musicXml") and previous.get("status") not in {"error", "cancelled"}:
            raise RuntimeError("這首已經辨識完成。重新辨識會蓋掉校正過的樂譜，所以不能重新辨識")
        queued = save_manifest(project, status="queued", error=None, **updates)
        try:
            start_song_processing(project)
        except BaseException:
            atomic_json(project / "manifest.json", previous)
            raise
    return queued


def end_wait_for_a_missing_job(project: Path) -> dict[str, Any]:
    """After a cancel: a song that still says it is being processed, though no job works on it, is cancelled."""
    with MANIFEST_LOCK:
        manifest = load_manifest(project)
        with PROCESSING_JOBS_LOCK:
            has_job = project.name in PROCESSING_JOBS
        if has_job or manifest.get("status") not in {"queued", "rendering", "recognizing"}:
            return manifest
        return save_manifest(project, status="cancelled", statusText="辨識已取消，可重新辨識或刪除", error=None)


def cancel_song_processing(project: Path, *, wait_seconds: float = 10) -> bool:
    with PROCESSING_JOBS_LOCK:
        job = PROCESSING_JOBS.get(project.name)
    if job is None:
        return True
    job.cancel()
    if job.thread is not None and job.thread is not threading.current_thread():
        job.thread.join(wait_seconds)
    return job.thread is None or not job.thread.is_alive()


def deleted_song_folders() -> list[Path]:
    """Library entries that are exactly a renamed, deleted song's folder (DELETED_SONG_FOLDER)."""
    try:
        entries = list(LIBRARY.iterdir())
    except OSError:
        return []
    return [
        entry for entry in entries
        if DELETED_SONG_FOLDER.fullmatch(entry.name)
        and entry.is_dir() and not entry.is_symlink() and not entry.is_junction()
    ]


def discard_deleted_song_folder(folder: Path) -> None:
    """Best effort, silent: the manifest goes first, so a leftover is never found as a song."""
    try:
        (folder / "manifest.json").unlink(missing_ok=True)
    except OSError:
        pass
    shutil.rmtree(folder, ignore_errors=True)


def sweep_deleted_songs() -> None:
    """Remove what earlier deletes could not (a file was open); also run when the server starts."""
    for folder in deleted_song_folders():
        discard_deleted_song_folder(folder)


def delete_song(project: Path) -> None:
    """Delete a song all or nothing: refused with nothing changed, or gone for good.

    The folder is renamed to a reserved name in one step before anything else
    changes.  Windows refuses that rename while any file of the song is open (a
    device loading a page, antivirus), and then the song is untouched.  Emptying
    the renamed folder afterwards may stop half-way; that leftover is swept later.
    """
    library_root = LIBRARY.resolve()
    resolved = project.resolve()
    if resolved.parent != library_root or not is_song_folder_name(resolved.name):
        raise ValueError("找不到要刪除的曲目")
    if not cancel_song_processing(resolved, wait_seconds=10):
        raise RuntimeError("辨識程序正在停止，請稍後再刪除")

    song_id = resolved.name
    renamed = library_root / f".deleting-{song_id}-{uuid.uuid4().hex}"
    with YOUTUBE_LOCK:
        # Deletes rename under this lock, so every leftover seen here is final.
        leftovers = deleted_song_folders()
        try:
            library = youtube_library_to_change()
        except StoredFileError as error:
            raise RuntimeError(SONG_YOUTUBE_SAVE_FAILED_MESSAGE) from error
        changed = False
        for video in library["videos"].values():
            song_ids = video_song_ids(video)
            if song_id in song_ids:
                set_video_song_ids(video, [item for item in song_ids if item != song_id])
                changed = True
        # Listing songs reads every manifest.json under MANIFEST_LOCK, so a listing
        # never holds one open across the rename.
        with MANIFEST_LOCK:
            try:
                os.rename(resolved, renamed)
            except OSError as error:
                print(f"delete {song_id} refused: {error}", flush=True)
                raise RuntimeError(SONG_IN_USE_MESSAGE) from error
        if changed:
            try:
                save_youtube_library(library)
            except BaseException as error:
                try:
                    with MANIFEST_LOCK:
                        os.rename(renamed, resolved)
                except OSError:
                    # The song cannot be put back: finish the delete.  Its old
                    # bindings name no song any more and are dropped on read.
                    pass
                else:
                    if not isinstance(error, Exception):
                        raise
                    print(f"delete {song_id} undone: {error}", flush=True)
                    raise RuntimeError(SONG_YOUTUBE_SAVE_FAILED_MESSAGE) from error
    try:
        clear_song_folder(song_id)
    except (FolderError, OSError):
        # The song is gone; a leftover assignment is filtered on read and
        # reset when the same PDF is imported again.
        pass
    forget_openings(song_id)
    for folder in (renamed, *leftovers):
        discard_deleted_song_folder(folder)


def recognition_status_text(project: Path, manifest: dict[str, Any]) -> str:
    recognizing = with_part("正在辨識{part}音符…", song_instrument_id(manifest))
    total_pages = len(manifest.get("pageUrls") or [])
    if total_pages < 1:
        return recognizing
    # homr transcribes one rendered page at a time and writes each result
    # beside its image, so finished exports are the progress counter.
    finished = len(list((project / "clarinet3-homr").glob("page-*.musicxml")))
    current_page = min(total_pages, finished + 1)
    return f"{recognizing}{current_page}/{total_pages} 頁"


@synchronized(MANIFEST_LOCK)
def refresh_derived_assets(project: Path, manifest: dict[str, Any] | None = None) -> dict[str, Any]:
    # The caller's snapshot may predate a background job or another device.  No waiting: a listing reads
    # every song this way, and every save needs the lock.
    manifest = load_manifest(project, wait=0)
    updates: dict[str, Any] = {}
    if manifest.get("musicXml") and not manifest.get("measureMap"):
        omr_candidates = sorted(
            (project / "clarinet3-omr").glob("*.omr"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
        if omr_candidates:
            try:
                updates["measureMap"] = extract_measure_map(omr_candidates[0], project / "measure-map.json")
            except Exception:
                pass
    if manifest.get("totalMusicXml") and not manifest.get("detectedParts"):
        try:
            detected_parts = extract_score_parts(project / manifest["totalMusicXml"])
            updates["detectedParts"] = detected_parts
            updates["partId"] = likely_own_part(detected_parts, song_instrument_id(manifest))
        except Exception:
            pass
    if (
        manifest.get("totalPdf")
        and not manifest.get("totalMusicXml")
        and manifest.get("backgroundStatus")
        and not manifest.get("backgroundNeedsSource")
    ):
        updates["backgroundNeedsSource"] = True
        updates["backgroundStatus"] = (
            "這份總譜頁數很多或聲部太密集，PDF 無法可靠地自動辨識。"
            "請在 PC 匯入同版本 MusicXML（.musicxml、.xml 或 .mxl）來加入其他分部聲音。"
        )
    if updates:
        manifest.update(updates)
        manifest["updatedAt"] = now_iso()
        atomic_json(project / "manifest.json", manifest)
    return normalize_manifest(project, manifest)


def song_manifest_paths() -> list[Path]:
    """Every song's manifest.json; reserved dot-folders (a deleted song's leftover) are never songs."""
    return [path for path in LIBRARY.glob("*/manifest.json") if is_song_folder_name(path.parent.name)]


# ---------------------------------------------------------------------------
# The picture on a song's card: the opening staves of its page 1, drawn by song_opening.py and kept in
# OPENINGS, never in the library.  Its name holds the version of the page it was cut from, and so does its
# URL: a page that changes gets a new URL, so a browser may keep a picture for good.
# ---------------------------------------------------------------------------
OPENING_LOCK = threading.Lock()  # they are drawn one at a time
UNDRAWABLE_OPENINGS: set[str] = set()  # names that failed, not tried again until the server restarts


def opening_source(project: Path, manifest: dict[str, Any]) -> tuple[Path, str] | None:
    """Page 1 of a song and the version of its card picture, or None for a song without a page."""
    from_manifest = manifest.get("pageUrls") or []
    if not from_manifest:
        return None
    try:
        page = (project / from_manifest[0]).resolve()
        if not page.is_relative_to(project.resolve()):
            return None
        found = page.stat()
    except (OSError, ValueError):
        return None
    try:
        import song_opening
    except ImportError:  # an environment without Pillow: cards without a picture
        return None
    version = f"{song_opening.RECIPE}-{found.st_mtime_ns}-{found.st_size}"
    return page, hashlib.sha256(version.encode()).hexdigest()[:12]


def opening_url(project: Path, manifest: dict[str, Any]) -> str | None:
    source = opening_source(project, manifest)
    return f"/api/songs/{urllib.parse.quote(project.name)}/opening?v={source[1]}" if source else None


def forget_openings(song_id: str, keep: Path | None = None) -> None:
    for old in OPENINGS.glob(f"{glob.escape(song_id)}-*.webp"):
        if old != keep and old.stem.rpartition("-")[0] == song_id:
            with contextlib.suppress(OSError):
                old.unlink()


def song_opening_file(project: Path) -> tuple[Path, str] | None:
    """The song's card picture, drawn now if there is none yet, and its version."""
    with MANIFEST_LOCK:
        source = opening_source(project, normalize_manifest(project, load_manifest(project)))
    if source is None:
        return None
    page, version = source
    target = OPENINGS / f"{project.name}-{version}.webp"
    if target.is_file():
        return target, version
    with OPENING_LOCK:
        if target.is_file():  # drawn while this request waited
            return target, version
        if target.name in UNDRAWABLE_OPENINGS:
            return None
        try:
            # A delete renames the song's folder under this lock, and Windows refuses that while a page is open.
            with MANIFEST_LOCK:
                page_png = page.read_bytes()
        except OSError:
            return None
        import song_opening
        try:
            picture = song_opening.draw_opening(page_png)
        except Exception as error:  # whatever is wrong with one page, its card only lacks a picture
            print(f"card picture of {project.name} not drawn: {error!r}", flush=True)
            UNDRAWABLE_OPENINGS.add(target.name)
            return None
        OPENINGS.mkdir(parents=True, exist_ok=True)
        partial = target.with_suffix(".partial")
        partial.write_bytes(picture)
        os.replace(partial, target)
        forget_openings(project.name, keep=target)
        return target, version


def draw_missing_openings() -> None:
    """Draw every card picture that is not there yet, and drop those of songs that are gone. Runs once, in the background."""
    projects = [path.parent for path in song_manifest_paths()]
    kept = {project.name for project in projects}
    for old in OPENINGS.glob("*.webp"):
        if old.stem.rpartition("-")[0] not in kept:
            with contextlib.suppress(OSError):
                old.unlink()
    for project in projects:
        try:
            song_opening_file(project)
        except Exception as error:  # deleted meanwhile, or its manifest cannot be read
            print(f"card picture of {project.name} skipped: {error!r}", flush=True)


TITLE_FIELD = re.compile(rb'"title"\s*:\s*("(?:[^"\\]|\\.)*")')


def name_of_unlisted_song(project: Path) -> str:
    """The song's folder, after its title if a damaged manifest still shows it.

    It often does: the file was cut off, or saved in the PC's old Chinese encoding.
    """
    try:
        found = TITLE_FIELD.search((project / "manifest.json").read_bytes())
    except OSError:
        found = None
    for encoding in ("utf-8", "cp950") if found else ():
        try:
            return f"「{json.loads(found[1].decode(encoding))}」（{project.name}）"
        except ValueError:
            continue
    return project.name


def unlisted_songs_message(damaged: list[str], locked: list[str]) -> str | None:
    def names(songs: list[str]) -> str:
        return "、".join(songs[:5]) + ("…" if len(songs) > 5 else "")

    sentences = []
    if damaged:
        sentences.append(
            f"有 {len(damaged)} 首曲目的資料檔損壞，沒有列在下面：{names(damaged)}。"
            "曲目沒有被刪除，修好它資料夾裡的 manifest.json 就會回來。"
        )
    if locked:
        sentences.append(
            f"有 {len(locked)} 首曲目暫時讀不到（可能有別的程式正在使用它的檔案），請稍後重新整理：{names(locked)}。"
        )
    return "".join(sentences) or None


def list_songs() -> tuple[list[dict[str, Any]], str | None]:
    """Every song that can be read, newest first, plus a message about the ones that cannot."""
    LIBRARY.mkdir(parents=True, exist_ok=True)
    songs: list[dict[str, Any]] = []
    damaged: list[str] = []
    locked: list[str] = []
    for manifest_path in song_manifest_paths():
        project = manifest_path.parent
        try:
            song = refresh_derived_assets(project)
            songs.append({**song, "openingUrl": opening_url(project, song)})
        except FileNotFoundError:
            continue  # deleted while the others were being read
        except Exception as error:
            # Whatever is wrong with one song, the others are still listed.
            print(f"song {project.name} not listed: {error!r}", flush=True)
            in_use = error.locked if isinstance(error, StoredFileError) else isinstance(error, OSError)
            (locked if in_use else damaged).append(name_of_unlisted_song(project))
    songs.sort(key=lambda item: item.get("createdAt", ""), reverse=True)
    return songs, unlisted_songs_message(damaged, locked)


def recover_interrupted_jobs() -> None:
    for manifest_path in song_manifest_paths():
        try:
            manifest = load_manifest(manifest_path.parent)
            if manifest.get("status") in ("queued", "rendering", "recognizing"):
                manifest["status"] = "error"
                manifest["statusText"] = "上次處理被中斷，請重新加入這份譜"
                manifest["error"] = "PC 在辨識完成前關閉"
                atomic_json(manifest_path, manifest)
        except (OSError, ValueError):
            continue  # the listing says which song this is; the server must start for the others


def ensure_shared_library_permissions() -> None:
    """Keep projects editable after switching between the two PC accounts."""
    for path in [LIBRARY, *LIBRARY.rglob("*")]:
        if path != LIBRARY and DELETED_SONG_FOLDER.fullmatch(path.relative_to(LIBRARY).parts[0]):
            continue  # a deleted song's leftover, swept next
        try:
            if path.is_dir():
                os.chmod(path, 0o775)
            elif path.is_file():
                os.chmod(path, path.stat().st_mode | 0o660)
        except OSError:
            continue
    if YOUTUBE_LIBRARY_FILE.is_file():
        try:
            os.chmod(YOUTUBE_LIBRARY_FILE, YOUTUBE_LIBRARY_FILE.stat().st_mode | 0o660)
        except OSError:
            pass
    if ACCESS_TOKEN_FILE.is_file():
        try:
            os.chmod(ACCESS_TOKEN_FILE, 0o660)
        except OSError:
            pass


GZIP_MIN_BYTES = 1024
GZIP_COMPRESS_LEVEL = 5
STREAM_CHUNK_BYTES = 65536
COMPRESSIBLE_SUFFIXES = frozenset({
    ".musicxml",
    ".xml",
    ".json",
    ".js",
    ".mjs",
    ".css",
    ".html",
    ".txt",
    ".svg",
})
_ETAG_TOKEN = re.compile(r'(?:W/)?"([^"]*)"')
_CLIENT_DISCONNECT_ERRORS = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)


def is_compressible_path(path: Path) -> bool:
    """Return whether a static or library file benefits from gzip encoding."""
    return path.suffix.lower() in COMPRESSIBLE_SUFFIXES


def accepts_gzip(header_value: str | None) -> bool:
    """Return whether an HTTP Accept-Encoding header permits gzip."""
    if not header_value:
        return False
    explicit_q: float | None = None
    wildcard_q: float | None = None
    for raw_item in header_value.split(","):
        parts = [part.strip() for part in raw_item.split(";") if part.strip()]
        if not parts:
            continue
        coding = parts[0].lower()
        q = 1.0
        for param in parts[1:]:
            if "=" not in param:
                continue
            key, val = param.split("=", 1)
            if key.strip().lower() == "q":
                try:
                    q = float(val.strip())
                except ValueError:
                    q = 0.0
        if coding in {"gzip", "x-gzip"}:
            explicit_q = q
        elif coding == "*":
            wildcard_q = q
    if explicit_q is not None:
        return explicit_q > 0.0
    if wildcard_q is not None:
        return wildcard_q > 0.0
    return False


def build_file_etag(stat_result: os.stat_result, *, gzipped: bool) -> str:
    """Derive a representation-specific weak ETag from file metadata."""
    suffix = "-gz" if gzipped else ""
    return f'W/"{stat_result.st_size}-{stat_result.st_mtime_ns}{suffix}"'


def _etag_opaque(etag: str) -> str | None:
    match = _ETAG_TOKEN.fullmatch(etag.strip())
    return match.group(1) if match else None


def if_none_match_matches(header_value: str | None, current_etag: str) -> bool:
    """Evaluate RFC 9110 If-None-Match using weak comparison."""
    if not header_value:
        return False
    stripped = header_value.strip()
    if stripped == "*":
        return True
    target_opaque = _etag_opaque(current_etag)
    if target_opaque is None:
        return False
    pos = 0
    length = len(stripped)
    while pos < length:
        while pos < length and stripped[pos] in " \t,":
            pos += 1
        if pos >= length:
            break
        match = _ETAG_TOKEN.match(stripped, pos)
        if not match:
            next_comma = stripped.find(",", pos)
            if next_comma < 0:
                break
            pos = next_comma + 1
            continue
        end = match.end()
        while end < length and stripped[end] in " \t":
            end += 1
        if end == length or stripped[end] == ",":
            if match.group(1) == target_opaque:
                return True
            pos = end + 1
        else:
            next_comma = stripped.find(",", end)
            if next_comma < 0:
                break
            pos = next_comma + 1
    return False


class _ByteRange(NamedTuple):
    status: str  # "none" | "ok" | "invalid"
    start: int = 0
    end: int = -1


def _is_ascii_digits(text: str) -> bool:
    return bool(text) and text.isascii() and text.isdigit()


def parse_byte_range(header_value: str | None, total_size: int) -> _ByteRange:
    """Parse a single-range HTTP Range header per RFC 9110 §14.1.2.

    Unknown units and multi-range requests return ``status="none"`` so the
    caller serves the full 200 representation.
    """
    if not header_value:
        return _ByteRange("none")
    raw = header_value.strip()
    if "=" not in raw:
        return _ByteRange("none")
    unit, spec = raw.split("=", 1)
    if unit.strip().lower() != "bytes":
        return _ByteRange("none")
    spec = spec.strip()
    if "," in spec:
        return _ByteRange("none")
    if "-" not in spec:
        return _ByteRange("invalid")
    start_str, end_str = spec.split("-", 1)
    start_str = start_str.strip()
    end_str = end_str.strip()
    if not start_str and not end_str:
        return _ByteRange("invalid")
    if total_size <= 0:
        return _ByteRange("invalid")
    if not start_str:
        if not _is_ascii_digits(end_str):
            return _ByteRange("invalid")
        suffix = int(end_str)
        if suffix <= 0:
            return _ByteRange("invalid")
        return _ByteRange("ok", max(0, total_size - suffix), total_size - 1)
    if not _is_ascii_digits(start_str):
        return _ByteRange("invalid")
    start = int(start_str)
    if start >= total_size:
        return _ByteRange("invalid")
    if not end_str:
        return _ByteRange("ok", start, total_size - 1)
    if not _is_ascii_digits(end_str):
        return _ByteRange("invalid")
    end = int(end_str)
    if end < start:
        return _ByteRange("invalid")
    return _ByteRange("ok", start, min(end, total_size - 1))


def _is_multipart_form_data(content_type: str | None) -> bool:
    if not isinstance(content_type, str) or not content_type.strip():
        return False
    msg = Message()
    try:
        msg["Content-Type"] = content_type
    except ValueError:
        return False
    if msg.get_content_type() != "multipart/form-data":
        return False
    boundary = msg.get_param("boundary")
    return isinstance(boundary, str) and bool(boundary.strip())


def _form_text(form: cgi.FieldStorage, name: str) -> str:
    value = form.getfirst(name, "")
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value if isinstance(value, str) else ""


def static_cache_policy(canonical_path: str) -> tuple[str, bool]:
    """Return (Cache-Control header, allow_etag) for a resolved public-site path."""
    lowered = canonical_path.lower()
    if lowered.startswith("/chunks/") and lowered.endswith(".js"):
        return "private, max-age=31536000, immutable", True
    if (
        (lowered.startswith("/audio/") and lowered.endswith(".m4a"))
        or lowered == "/pdf.worker.min.mjs"
        or lowered.startswith("/pdfjs/")
    ):
        return "private, max-age=86400", True
    return "no-store", False


def gzip_file_handle(handle: Any) -> bytes:
    """Compress an open binary file in fixed-size chunks without reading it whole."""
    buffer = io.BytesIO()
    with gzip.GzipFile(fileobj=buffer, mode="wb", compresslevel=GZIP_COMPRESS_LEVEL, mtime=0) as gz:
        while True:
            chunk = handle.read(STREAM_CHUNK_BYTES)
            if not chunk:
                break
            gz.write(chunk)
    return buffer.getvalue()


class PracticeHandler(SimpleHTTPRequestHandler):
    server_version = APP_HTTP_AGENT
    protocol_version = "HTTP/1.1"
    timeout = 30
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".m4a": "audio/mp4",
        ".wasm": "application/wasm",
        ".mjs": "text/javascript",
    }

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(SITE), **kwargs)

    def log_message(self, format_string: str, *args: Any) -> None:
        print(f"{self.client_address[0]} - {format_string % args}", flush=True)

    def handle_one_request(self) -> None:
        # Clear per-request state before reading the next Keep-Alive request.
        self._tailscale_hosts = frozenset()
        self._has_cache_control = False
        self._request_body_consumed = False
        self._head_only = False
        try:
            self.raw_requestline = self.rfile.readline(65537)
            if len(self.raw_requestline) > 65536:
                self.requestline = ""
                self.request_version = ""
                self.command = ""
                self.send_error(HTTPStatus.REQUEST_URI_TOO_LONG)
                return
            if not self.raw_requestline:
                self.close_connection = True
                return
            if not self.parse_request():
                return
            mname = "do_" + self.command
            if not hasattr(self, mname):
                self.send_error(
                    HTTPStatus.NOT_IMPLEMENTED,
                    f"Unsupported method ({self.command!r})",
                )
                return
            method = getattr(self, mname)
            try:
                method()
            except StoredFileError as error:
                # Files are read before anything is answered. Without this the device only sees a dropped connection.
                self.json_response(
                    {"error": str(error)},
                    HTTPStatus.SERVICE_UNAVAILABLE if error.locked else HTTPStatus.INTERNAL_SERVER_ERROR,
                )
            self.wfile.flush()
        except TimeoutError:
            self.close_connection = True
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True

    def _get_header(self, name: str) -> str | None:
        headers = getattr(self, "headers", None)
        if headers is None:
            return None
        get_all = getattr(headers, "get_all", None)
        if callable(get_all):
            values = get_all(name)
            if values:
                return ", ".join(str(v) for v in values)
            return None
        value = headers.get(name)
        if value is not None:
            return str(value)
        if isinstance(headers, dict):
            lowered = name.lower()
            for key, item in headers.items():
                if str(key).lower() == lowered:
                    return str(item)
        return None

    def _has_request_body(self) -> bool:
        if self._get_header("Transfer-Encoding"):
            return True
        raw_length = self._get_header("Content-Length")
        if raw_length is None or not raw_length.strip():
            return False
        try:
            return int(raw_length.strip()) > 0
        except ValueError:
            return True

    def _should_close_after_error(self, status: int) -> bool:
        return (
            int(status) >= 400
            and not getattr(self, "_request_body_consumed", False)
            and self._has_request_body()
        )

    def send_response(self, code: int, message: str | None = None) -> None:
        self._has_cache_control = False
        super().send_response(code, message)

    def send_header(self, keyword: str, value: str) -> None:
        if keyword.lower() == "cache-control":
            self._has_cache_control = True
        super().send_header(keyword, value)

    def end_headers(self) -> None:
        # Default to no-store so upgraded UI entrypoints, APIs, and errors are
        # never cached unless a route explicitly selects a stricter static tier.
        if not getattr(self, "_has_cache_control", False):
            self.send_header("Cache-Control", "no-store")
        # YouTube embeds now require an HTTP Referer.  Preserve only the local
        # site's origin when crossing to YouTube, without exposing URL paths.
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self._has_cache_control = False
        super().end_headers()

    _NOT_FOUND_HTML = """<!doctype html>
<html lang="zh-Hant">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>找不到這個頁面 · CueScore</title>
    <script>
      (() => {
        let saved;
        try { saved = window.localStorage.getItem("cuescore-theme"); } catch {}
        document.documentElement.dataset.theme = saved === "light" || saved === "dark"
          ? saved
          : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      })();
    </script>
    <style>
      :root { color-scheme: light dark; }
      body { margin: 0; padding: 24px; font-family: system-ui, -apple-system, sans-serif; background: #f2eee4; color: #18343d; }
      main { max-width: 520px; margin: 80px auto; padding: 24px; border-radius: 18px; border: 1px solid #d8dedb; background: #fffefb; text-align: center; }
      h1 { margin: 0 0 12px; font-size: 22px; }
      p { margin: 0 0 20px; color: #58696d; line-height: 1.6; }
      a { display: inline-block; padding: 10px 20px; border-radius: 999px; background: #157f80; color: #fffefb; text-decoration: none; font-weight: 600; }
      html[data-theme="dark"] body { background: #101c20; color: #edf6f3; }
      html[data-theme="dark"] main { border-color: #3b5357; background: #192a2e; }
      html[data-theme="dark"] p { color: #b2c6c3; }
    </style>
  </head>
  <body>
    <main>
      <h1>找不到這個頁面</h1>
      <p>這個網址不存在，或內容已經移動。</p>
      <a href="/">回曲庫</a>
    </main>
  </body>
</html>
"""


    def send_error(
        self,
        code: int,
        message: str | None = None,
        explain: str | None = None,
        *,
        html_body: str | None = None,
    ) -> None:
        try:
            shortmsg, longmsg = self.responses[code]
        except KeyError:
            shortmsg, longmsg = "???", "???"
        if message is None:
            message = shortmsg
        if explain is None:
            explain = longmsg
        self.log_error("code %d, message %s", code, message)
        keep_alive = (
            not getattr(self, "close_connection", True)
            and int(code) == HTTPStatus.NOT_FOUND
            and getattr(self, "command", None) in {"GET", "HEAD"}
            and not self._has_request_body()
        )
        body: bytes | None = None
        if int(code) >= 200 and int(code) not in (
            HTTPStatus.NO_CONTENT,
            HTTPStatus.RESET_CONTENT,
            HTTPStatus.NOT_MODIFIED,
        ):
            if html_body is not None:
                body = html_body.encode("utf-8", "replace")
                content_type = "text/html; charset=utf-8"
            else:
                content = self.error_message_format % {
                    "code": int(code),
                    "message": html.escape(message, quote=False),
                    "explain": html.escape(explain, quote=False),
                }
                body = content.encode("utf-8", "replace")
                content_type = self.error_content_type
        else:
            content_type = self.error_content_type
        try:
            self.send_response(code, message)
            self.send_header("Cache-Control", "no-store")
            if not keep_alive:
                self.send_header("Connection", "close")
            if body is not None:
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
            else:
                self.send_header("Content-Length", "0")
            self.end_headers()
            if (
                body
                and not getattr(self, "_head_only", False)
                and getattr(self, "command", "GET") != "HEAD"
            ):
                self.wfile.write(body)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True

    def json_response(
        self,
        value: Any,
        status: int = 200,
        headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(value, ensure_ascii=False).encode("utf-8")
        use_gzip = len(body) >= GZIP_MIN_BYTES and accepts_gzip(self._get_header("Accept-Encoding"))
        if use_gzip:
            body = gzip.compress(body, compresslevel=GZIP_COMPRESS_LEVEL, mtime=0)
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Vary", "Accept-Encoding")
            if use_gzip:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            if self._should_close_after_error(status) or getattr(self, "close_connection", False):
                self.send_header("Connection", "close")
            for name, header_value in (headers or {}).items():
                self.send_header(name, header_value)
            self.end_headers()
            if not getattr(self, "_head_only", False) and getattr(self, "command", "GET") != "HEAD":
                self.wfile.write(body)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True

    def _serve_json_cached(
        self,
        value: Any,
        *,
        cache_control: str,
        vary: str | None = None,
        head_only: bool = False,
    ) -> None:
        raw_body = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        use_gzip = len(raw_body) >= GZIP_MIN_BYTES and accepts_gzip(self._get_header("Accept-Encoding"))
        digest = hashlib.sha256(raw_body).hexdigest()[:32]
        etag = f'W/"geom-{digest}{"-gz" if use_gzip else ""}"'
        vary_header = f"{vary}, Accept-Encoding" if vary else "Accept-Encoding"
        try:
            if if_none_match_matches(self._get_header("If-None-Match"), etag):
                self.send_response(HTTPStatus.NOT_MODIFIED)
                self.send_header("Cache-Control", cache_control)
                self.send_header("ETag", etag)
                self.send_header("Vary", vary_header)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            body = gzip.compress(raw_body, compresslevel=GZIP_COMPRESS_LEVEL, mtime=0) if use_gzip else raw_body
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", cache_control)
            self.send_header("ETag", etag)
            self.send_header("Vary", vary_header)
            if use_gzip:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if not head_only and getattr(self, "command", "GET") != "HEAD":
                self.wfile.write(body)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True

    def read_json(self) -> dict[str, Any]:
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except (TypeError, ValueError) as error:
            raise ValueError("設定內容過大或為空") from error
        if content_length <= 0 or content_length > MAX_JSON_UPLOAD:
            raise ValueError("設定內容過大或為空")
        raw = self.rfile.read(content_length)
        self._request_body_consumed = len(raw) == content_length
        try:
            value = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError("設定格式損壞") from error
        if not isinstance(value, dict):
            raise ValueError("設定格式不正確")
        return value

    def has_library_access(self) -> bool:
        return client_has_library_access(
            self.client_address[0], self.headers.get("Cookie"),
            tailscale_verified=bool(getattr(self, "_tailscale_hosts", frozenset())),
        )

    def require_private_request_target(self) -> bool:
        # Recheck on every request, including a reused HTTP connection. Never
        # use forwarded/identity headers or retain trust after daemon failure.
        local_address, local_port = self.connection.getsockname()[:2]
        client_address = self.client_address[0]
        self._tailscale_hosts = verified_tailscale_hosts(client_address, local_address)
        if request_origin_is_safe(
            self._get_header("Origin"),
            self._get_header("Host"),
            self._tailscale_hosts,
            client_address=client_address,
            local_address=local_address,
            local_port=local_port,
        ):
            return True
        self.json_response(
            {"error": (
                f"已連到 {APP_NAME}，但 PC 無法驗證這個網址或連線。"
                "Tailscale 使用者請確認 PC 的系統服務已登入；"
                "請確認這台 PC 的 Tailscale Windows 服務正常執行。"
                "同 Wi-Fi 請使用 PC 顯示的區網 IP 網址。"
            ), "errorCode": "connection_not_verified"},
            HTTPStatus.FORBIDDEN,
        )
        return False

    def require_library_access(self) -> bool:
        if self.has_library_access():
            return True
        self.json_response(
            {"error": "請先使用 PC 顯示的配對碼連接曲庫", "pairingRequired": True},
            HTTPStatus.UNAUTHORIZED,
        )
        return False

    def require_write_access(self) -> bool:
        if self.has_library_access():
            return True
        self.json_response(
            {"error": "請先在私人 Wi-Fi 配對，或透過已驗證的 Tailscale 連線開啟曲庫"},
            HTTPStatus.FORBIDDEN,
        )
        return False

    def _serve_file(
        self,
        target: Path,
        *,
        mime: str,
        cache_control: str,
        allow_etag: bool,
        head_only: bool,
    ) -> None:
        try:
            handle = target.open("rb")
        except OSError:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        try:
            with handle:
                st = os.fstat(handle.fileno())
                compressible = is_compressible_path(target)
                # RFC 9110 §14.2: ignore Range on HEAD.
                # RFC 9110 §13.1.5: If-Range requires strong ETag comparison; since we issue weak ETags,
                # conservatively ignore Range and send the full 200 representation whenever If-Range is sent.
                range_header = (
                    None
                    if head_only or self._get_header("If-Range") is not None
                    else self._get_header("Range")
                )
                byte_range = parse_byte_range(range_header, st.st_size)
                use_gzip = (
                    compressible
                    and st.st_size >= GZIP_MIN_BYTES
                    and accepts_gzip(self._get_header("Accept-Encoding"))
                    and byte_range.status == "none"
                )
                etag = build_file_etag(st, gzipped=use_gzip) if allow_etag else None
                if etag is not None and if_none_match_matches(self._get_header("If-None-Match"), etag):
                    self.send_response(HTTPStatus.NOT_MODIFIED)
                    self.send_header("Cache-Control", cache_control)
                    self.send_header("ETag", etag)
                    if compressible:
                        self.send_header("Vary", "Accept-Encoding")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return

                if byte_range.status == "invalid":
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes */{st.st_size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return

                if byte_range.status == "ok":
                    length = byte_range.end - byte_range.start + 1
                    handle.seek(byte_range.start)
                    self.send_response(HTTPStatus.PARTIAL_CONTENT)
                    self.send_header("Content-Type", mime)
                    self.send_header("Cache-Control", cache_control)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {byte_range.start}-{byte_range.end}/{st.st_size}")
                    if etag is not None:
                        self.send_header("ETag", etag)
                    if compressible:
                        self.send_header("Vary", "Accept-Encoding")
                    self.send_header("Content-Length", str(length))
                    self.end_headers()
                    if not head_only:
                        remaining = length
                        while remaining > 0:
                            chunk = handle.read(min(STREAM_CHUNK_BYTES, remaining))
                            if not chunk:
                                self.close_connection = True
                                break
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
                    return

                if use_gzip:
                    payload = gzip_file_handle(handle)
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", mime)
                    self.send_header("Cache-Control", cache_control)
                    if etag is not None:
                        self.send_header("ETag", etag)
                    self.send_header("Vary", "Accept-Encoding")
                    self.send_header("Content-Encoding", "gzip")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    if not head_only:
                        self.wfile.write(payload)
                    return

                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", mime)
                self.send_header("Cache-Control", cache_control)
                if etag is not None:
                    self.send_header("ETag", etag)
                if compressible:
                    self.send_header("Vary", "Accept-Encoding")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(st.st_size))
                self.end_headers()
                if not head_only:
                    shutil.copyfileobj(handle, self.wfile, STREAM_CHUNK_BYTES)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True

    def _serve_library_path(self, raw_path: str, *, head_only: bool) -> None:
        if not self.require_library_access():
            return
        unquoted = urllib.parse.unquote(raw_path.removeprefix("/library/"))
        if "\x00" in unquoted:
            self.send_error(HTTPStatus.BAD_REQUEST)
            return
        if not unquoted or unquoted.endswith("/") or unquoted.endswith("\\"):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        relative = Path(unquoted)
        if relative.is_absolute() or ".." in relative.parts:
            self.send_error(HTTPStatus.BAD_REQUEST)
            return
        library_root = LIBRARY.resolve()
        try:
            target = (LIBRARY / relative).resolve()
        except OSError:
            self.send_error(HTTPStatus.BAD_REQUEST)
            return
        if not target.is_relative_to(library_root) or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        # A file inside a folder is a song's file only if that folder may be a song.
        resolved_parts = target.relative_to(library_root).parts
        if any(len(parts) > 1 and not is_song_folder_name(parts[0]) for parts in (relative.parts, resolved_parts)):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        if (len(resolved_parts) == 2 and target.name == "measure-map.json"
                and self._get_header("X-CueScore-Note-Geometry") == "1"):
            enriched = map_with_note_geometry(target)
            if enriched is not None:
                self._serve_json_cached(
                    enriched,
                    cache_control="private, no-cache",
                    vary="X-CueScore-Note-Geometry",
                    head_only=head_only,
                )
                return
        mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        self._serve_file(
            target,
            mime=mime,
            cache_control="private, no-cache",
            allow_etag=True,
            head_only=head_only,
        )

    def _serve_opening(self, parsed: urllib.parse.ParseResult, *, head_only: bool) -> None:
        if not self.require_library_access():
            return
        song_id = urllib.parse.unquote(parsed.path.split("/")[3])
        project = LIBRARY / song_id
        found = None
        if is_song_folder_name(song_id) and (project / "manifest.json").is_file():
            try:
                found = song_opening_file(project)
            except (OSError, ValueError) as error:
                print(f"card picture of {song_id} not served: {error!r}", flush=True)
        if found is None:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        target, version = found
        asked = urllib.parse.parse_qs(parsed.query).get("v", [""])[0]
        self._serve_file(
            target,
            mime="image/webp",
            cache_control="private, max-age=31536000, immutable" if asked == version else "private, no-cache",
            allow_etag=True,
            head_only=head_only,
        )

    def _serve_static_path(self, parsed: urllib.parse.ParseResult, *, head_only: bool) -> None:
        site_root = Path(getattr(self, "directory", str(SITE))).resolve()
        unquoted = urllib.parse.unquote(parsed.path or "/")
        if "\x00" in unquoted:
            self.send_error(HTTPStatus.BAD_REQUEST)
            return
        rel_text = unquoted.lstrip("/")
        if not rel_text:
            target = (site_root / "index.html").resolve()
        else:
            relative = Path(rel_text)
            if relative.is_absolute() or ".." in relative.parts:
                self.send_error(HTTPStatus.BAD_REQUEST)
                return
            try:
                candidate = (site_root / relative).resolve()
            except OSError:
                self.send_error(HTTPStatus.BAD_REQUEST)
                return
            if not candidate.is_relative_to(site_root):
                self.send_error(HTTPStatus.NOT_FOUND, html_body=self._NOT_FOUND_HTML)
                return
            if candidate.is_dir():
                if not parsed.path.endswith("/"):
                    location = urllib.parse.quote(
                        "/" + candidate.relative_to(site_root).as_posix() + "/",
                        safe="/",
                    )
                    if parsed.query:
                        location = f"{location}?{parsed.query}"
                    try:
                        self.send_response(HTTPStatus.MOVED_PERMANENTLY)
                        self.send_header("Location", location)
                        self.send_header("Cache-Control", "no-store")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except _CLIENT_DISCONNECT_ERRORS:
                        self.close_connection = True
                    return
                target = (candidate / "index.html").resolve()
            elif unquoted.endswith("/") or unquoted.endswith("\\"):
                self.send_error(HTTPStatus.NOT_FOUND, html_body=self._NOT_FOUND_HTML)
                return
            else:
                target = candidate
        if not target.is_relative_to(site_root) or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, html_body=self._NOT_FOUND_HTML)
            return
        canonical = "/" + target.relative_to(site_root).as_posix()
        cache_control, allow_etag = static_cache_policy(canonical)
        mime = self.guess_type(str(target))
        self._serve_file(
            target,
            mime=mime,
            cache_control=cache_control,
            allow_etag=allow_etag,
            head_only=head_only,
        )

    def _handle_read(self, *, head_only: bool) -> None:
        self._head_only = head_only
        if not self.require_private_request_target():
            return
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/favicon.ico":
            try:
                self.send_response(HTTPStatus.NO_CONTENT)
                self.send_header("Content-Length", "0")
                self.end_headers()
            except _CLIENT_DISCONNECT_ERRORS:
                self.close_connection = True
            return
        if parsed.path == "/api/health":
            self.json_response(health_payload(
                self.client_address[0], self.headers.get("Cookie"),
                tailscale_verified=bool(self._tailscale_hosts),
            ))
            return
        if parsed.path == "/api/songs":
            if not self.require_library_access():
                return
            is_host = is_this_host_client(self.client_address[0])
            folders, folders_error = load_folders()
            songs, songs_error = list_songs()
            payload = {
                "songs": songs,
                "canWrite": self.has_library_access(),
                "canControlHost": is_host,
                "pairingCode": PAIRING_CODE if is_host else None,
                "port": PORT,
                "ipadUrl": ipad_access_url(PORT),
                **youtube_library_fields(),
                "folders": folders,
            }
            if songs_error:
                payload["songsError"] = songs_error
            if folders_error:
                payload["foldersError"] = folders_error
            self.json_response(payload)
            return
        if re.fullmatch(r"/api/songs/[^/]+/opening", parsed.path):
            self._serve_opening(parsed, head_only=head_only)
            return
        if parsed.path.startswith("/library/"):
            self._serve_library_path(parsed.path, head_only=head_only)
            return
        self._serve_static_path(parsed, head_only=head_only)

    def do_GET(self) -> None:
        self._handle_read(head_only=False)

    def do_HEAD(self) -> None:
        self._handle_read(head_only=True)

    def do_POST(self) -> None:
        self._head_only = False
        if not self.require_private_request_target():
            return
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/pair":
            if not is_private_network_client(self.client_address[0]):
                self.json_response({"error": "只能從同一個私人 Wi-Fi 配對"}, HTTPStatus.FORBIDDEN)
                return
            try:
                body = self.read_json()
                if not pairing_code_is_valid(self.client_address[0], body.get("code")):
                    self.json_response({"error": "配對碼不正確或嘗試次數過多"}, HTTPStatus.UNAUTHORIZED)
                    return
                self.json_response(
                    {"ok": True},
                    headers={"Set-Cookie": access_cookie_header()},
                )
            except ValueError as error:
                self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
            return
        if parsed.path == "/api/import":
            if not self.require_write_access():
                return
            self.handle_import()
            return
        if parsed.path == "/api/shutdown":
            if not self.require_write_access():
                return
            self.json_response({"ok": True})
            def stop_server() -> None:
                with PROCESSING_JOBS_LOCK:
                    jobs = list(PROCESSING_JOBS.values())
                for job in jobs:
                    job.cancel()
                for job in jobs:
                    if job.thread is not None:
                        job.thread.join(10)
                self.server.shutdown()

            threading.Thread(target=stop_server, daemon=True).start()
            return
        if parsed.path.startswith("/api/youtube/"):
            if not self.require_write_access():
                return
            self.handle_youtube_action(parsed.path.removeprefix("/api/youtube/"))
            return
        if parsed.path.startswith("/api/folders/"):
            if not self.require_write_access():
                return
            action = parsed.path.removeprefix("/api/folders/")
            self.respond_folders(lambda body: run_folders_action(action, body))
            return
        parts = [part for part in parsed.path.split("/") if part]
        if len(parts) == 4 and parts[:2] == ["api", "songs"]:
            song_id, action = parts[2], parts[3]
            project = LIBRARY / song_id
            if not is_song_folder_name(song_id) or not project.is_dir():
                self.json_response({"error": "找不到曲目"}, HTTPStatus.NOT_FOUND)
                return
            if not self.require_write_access():
                return
            if action == "practice":
                try:
                    body = self.read_json()
                    practice_status = str(body.get("practiceStatus") or "").strip()
                    self.json_response(normalize_manifest(project, update_practice_status(project, practice_status)))
                except Exception as error:
                    self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
                return
            if action == "report":
                try:
                    self.json_response(add_report(project, self.read_json()))
                except Exception as error:
                    self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
                return
            if action == "cancel":
                with MANIFEST_LOCK:  # a song being queued right now has its job once this is free
                    manifest = normalize_manifest(project, load_manifest(project))
                if manifest.get("status") not in {"queued", "rendering", "recognizing"}:
                    self.json_response({"error": "這份樂譜目前沒有在辨識"}, HTTPStatus.CONFLICT)
                    return
                if not cancel_song_processing(project, wait_seconds=10):
                    self.json_response({"error": "辨識程序正在停止，請稍後再試"}, HTTPStatus.CONFLICT)
                    return
                self.json_response(normalize_manifest(project, end_wait_for_a_missing_job(project)))
                return
            if action == "delete":
                try:
                    delete_song(project)
                    self.json_response({"ok": True})
                except Exception as error:
                    self.json_response({"error": str(error)}, HTTPStatus.CONFLICT)
                return
            if action == "folder":
                self.respond_folders(lambda body: set_song_folder(song_id, body))
                return
            if action == "retry-background":
                self.json_response({"error": "新版本已停止建立新的總譜背景"}, HTTPStatus.GONE)
                return
            if action == "retry-song":
                manifest = normalize_manifest(project, load_manifest(project))
                if manifest.get("status") in {"queued", "rendering", "recognizing"}:
                    self.json_response({"error": "曲目仍在處理中"}, HTTPStatus.CONFLICT)
                    return
                try:
                    queued = queue_song_processing(
                        project, statusText=with_part("準備重新辨識{part}…", manifest["instrument"]),
                    )
                except FileNotFoundError:
                    self.json_response({"error": "找不到曲目"}, HTTPStatus.NOT_FOUND)
                    return
                except RuntimeError as error:
                    self.json_response({"error": str(error)}, HTTPStatus.CONFLICT)
                    return
                self.json_response(normalize_manifest(project, queued), HTTPStatus.ACCEPTED)
                return
            if action == "import-background":
                self.handle_background_import(project)
                return
            if action == "select-part":
                try:
                    body = self.read_json()
                    part_id = str(body.get("partId") or "").strip()
                    self.json_response(normalize_manifest(project, select_background_part(project, part_id)))
                except Exception as error:
                    self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
                return
        self.json_response({"error": "未知操作"}, HTTPStatus.NOT_FOUND)

    def respond_folders(self, action: Any) -> None:
        try:
            self.json_response(action(self.read_json()))
        except FolderError as error:
            self.json_response({"error": str(error)}, error.status)
        except ValueError as error:
            self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
        except OSError:
            self.json_response({"error": "無法寫入資料夾設定檔，請稍後再試"}, HTTPStatus.INTERNAL_SERVER_ERROR)

    def handle_youtube_action(self, action: str) -> None:
        try:
            body = self.read_json()
            playlist_snapshot = None
            resolved_videos = {}
            if action == "sync-playlist":
                # Slow network title lookups must not hold the mutation lock.
                snapshot = youtube_library_to_change()
                playlist_snapshot = snapshot.get("playlist")
                sync_youtube_playlist(snapshot, body.get("videoIds"), body.get("titles"))
                resolve_youtube_titles(snapshot)
                resolved_videos = snapshot["videos"]
            elif action == "source":
                url = str(body.get("url") or "")
                parsed_source = parse_youtube_url(url)
                snapshot = youtube_library_to_change()
                source_video_id = parsed_source.get("videoId")
                if source_video_id:
                    ensure_youtube_video(snapshot, source_video_id)
                    if parsed_source["kind"] == "video" and source_video_id not in snapshot["standaloneVideoIds"]:
                        snapshot["standaloneVideoIds"].append(source_video_id)
                resolve_youtube_titles(snapshot)
                resolved_videos = snapshot["videos"]
            self._apply_youtube_action(action, body, playlist_snapshot, resolved_videos)
        except Exception as error:
            self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)

    @staticmethod
    def _merge_resolved_titles(library: dict[str, Any], resolved_videos: dict[str, Any]) -> bool:
        changed = False
        for video_id, resolved in resolved_videos.items():
            current = library["videos"].get(video_id)
            if current is None or current.get("title"):
                continue
            title = resolved.get("title", "")
            unavailable = bool(resolved.get("titleUnavailable", False))
            if title or unavailable:
                current["title"] = title
                current["titleUnavailable"] = unavailable
                current["updatedAt"] = now_iso()
                changed = True
        return changed

    @synchronized(YOUTUBE_LOCK)
    def _apply_youtube_action(self, action, body, playlist_snapshot, resolved_videos) -> None:
        library = youtube_library_to_change()
        if action == "source":
            library = configure_youtube_url(str(body.get("url") or ""))
            if self._merge_resolved_titles(library, resolved_videos):
                library = save_youtube_library(library)
            self.json_response({"youtubeLibrary": library})
            return
        if action == "sync-playlist":
            sync_youtube_playlist(library, body.get("videoIds"), body.get("titles"))
            if library.get("playlist") != playlist_snapshot:
                raise ValueError("播放清單已變更，請重新載入後再同步")
            self._merge_resolved_titles(library, resolved_videos)
            self.json_response({"youtubeLibrary": save_youtube_library(library)})
            return
        if action == "bind":
            video_id = valid_video_id(body.get("videoId"))
            song_id = str(body.get("songId") or "").strip()
            if not video_id:
                raise ValueError("YouTube 影片代碼格式不正確")
            if not song_has_manifest(song_id):
                raise ValueError("找不到要配對的樂譜")
            replaced = bind_youtube_video(
                library,
                video_id,
                song_id,
                str(body.get("title") or ""),
                replace_existing=body.get("replaceExisting") is True,
            )
            self.json_response({
                "youtubeLibrary": save_youtube_library(library),
                "replacedExisting": replaced,
            })
            return
        if action == "unbind":
            video_id = valid_video_id(body.get("videoId"))
            if not video_id:
                raise ValueError("YouTube 影片代碼格式不正確")
            raw_song_id = body.get("songId")
            if raw_song_id is not None and not isinstance(raw_song_id, str):
                raise ValueError("樂譜代碼格式不正確")
            song_id = raw_song_id.strip() if isinstance(raw_song_id, str) else ""
            try:
                unbind_youtube_video(library, video_id, song_id or None)
            except KeyError:
                self.json_response({"error": "找不到這支 YouTube 影片"}, HTTPStatus.NOT_FOUND)
                return
            self.json_response({"youtubeLibrary": save_youtube_library(library)})
            return
        if action == "save-segment":
            video_id = valid_video_id(body.get("videoId"))
            raw_segment = body.get("segment")
            if not video_id or not isinstance(raw_segment, dict):
                raise ValueError("片段設定格式不正確")
            video = ensure_youtube_video(library, video_id)
            if not video.get("songId"):
                raise ValueError("請先把影片配對到樂譜")
            try:
                start = float(raw_segment.get("startSeconds"))
                end = float(raw_segment.get("endSeconds"))
            except (TypeError, ValueError) as error:
                raise ValueError("請設定有效的影片開始與結束時間") from error
            if start < 0 or end <= start or end - start < .25 or end > 24 * 60 * 60:
                raise ValueError("影片結束時間必須晚於開始時間")
            score_start = str(raw_segment.get("scoreStartOccurrenceId") or "").strip()
            score_end = str(raw_segment.get("scoreEndOccurrenceId") or "").strip()
            if not score_start or not score_end:
                raise ValueError("請確認對應的樂譜開始與結束小節")
            segment_id = str(raw_segment.get("id") or uuid.uuid4().hex).strip()[:80]
            name = " ".join(str(raw_segment.get("name") or "練習片段").split())[:80] or "練習片段"
            segment = {
                "id": segment_id,
                "name": name,
                "startSeconds": round(start, 3),
                "endSeconds": round(end, 3),
                "scoreStartOccurrenceId": score_start[:100],
                "scoreEndOccurrenceId": score_end[:100],
                "confirmed": True,
                "updatedAt": now_iso(),
            }
            segments = [item for item in video.get("segments", []) if item.get("id") != segment_id]
            segments.append(segment)
            video["segments"] = segments
            video["updatedAt"] = now_iso()
            self.json_response({"youtubeLibrary": save_youtube_library(library), "segment": segment})
            return
        if action == "delete-segment":
            video_id = valid_video_id(body.get("videoId"))
            segment_id = str(body.get("segmentId") or "").strip()
            if not video_id or not segment_id:
                raise ValueError("找不到要刪除的片段")
            video = ensure_youtube_video(library, video_id)
            video["segments"] = [item for item in video.get("segments", []) if item.get("id") != segment_id]
            video["updatedAt"] = now_iso()
            self.json_response({"youtubeLibrary": save_youtube_library(library)})
            return
        self.json_response({"error": "未知的 YouTube 設定操作"}, HTTPStatus.NOT_FOUND)

    def _parse_multipart_form(
        self,
        *,
        max_bytes: int,
        size_error: str,
        format_error: str,
    ) -> cgi.FieldStorage:
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except (TypeError, ValueError) as error:
            raise ValueError(format_error) from error
        if content_length <= 0 or content_length > max_bytes:
            raise ValueError(size_error)
        content_type = self._get_header("Content-Type") or ""
        if not _is_multipart_form_data(content_type):
            self.log_error("import rejected: unsupported Content-Type %r", content_type)
            raise ValueError(format_error)
        try:
            form = cgi.FieldStorage(
                fp=self.rfile,
                headers=self.headers,
                environ={"REQUEST_METHOD": "POST", "CONTENT_TYPE": content_type},
            )
        except Exception as error:
            self.log_error("multipart parse failed: %s: %s", type(error).__name__, error)
            raise ValueError(format_error) from None
        remaining = content_length - getattr(form, "bytes_read", content_length)
        if 0 < remaining <= 4096:
            remaining -= len(self.rfile.read(remaining))
        self._request_body_consumed = remaining == 0
        if remaining != 0:
            self.close_connection = True
        if form.list is None:
            self.log_error("multipart form is not indexable")
            raise ValueError(format_error)
        return form

    def handle_background_import(self, project: Path) -> None:
        try:
            form = self._parse_multipart_form(
                max_bytes=MAX_MUSICXML_UPLOAD + 1_000_000,
                size_error="MusicXML 上傳內容過大或為空",
                format_error="上傳格式不正確，請重新選擇總譜 MusicXML",
            )
            field = form["background"] if "background" in form else None
            if (
                field is None
                or not getattr(field, "filename", None)
                or not getattr(field, "file", None)
                or isinstance(field.file, io.TextIOBase)
            ):
                raise ValueError("請選擇總譜 MusicXML")
            buffer = io.BytesIO()
            size = 0
            while chunk := field.file.read(64 * 1024):
                size += len(chunk)
                if size > MAX_MUSICXML_UPLOAD:
                    raise ValueError("MusicXML 檔案為空或超過 50 MB")
                buffer.write(chunk)
            raw = buffer.getvalue()
            filename = str(getattr(field, "filename", "total-score.musicxml"))
            payload = uploaded_musicxml(raw, filename)
            instrument_id = song_instrument_id(load_manifest(project))
            manifest = save_manifest(project, **store_background_musicxml(project, payload, instrument_id))
            self.json_response(normalize_manifest(project, manifest))
        except ValueError as error:
            self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
        except Exception as error:
            self.log_error("background import failed: %s: %s", type(error).__name__, error)
            self.json_response({"error": "無法處理這份總譜 MusicXML，請確認檔案後再試"}, HTTPStatus.BAD_REQUEST)

    def handle_import(self) -> None:
        try:
            form = self._parse_multipart_form(
                max_bytes=MAX_UPLOAD + 3_000_000,
                size_error="上傳內容過大或為空",
                format_error="上傳格式不正確，請重新選擇分部譜 PDF",
            )
            instrument_id = requested_instrument(_form_text(form, "instrument"))
            part_field = form["part"] if "part" in form else None
            if (
                part_field is None
                or not getattr(part_field, "filename", None)
                or not getattr(part_field, "file", None)
                or isinstance(part_field.file, io.TextIOBase)
            ):
                raise ValueError(with_part("請選擇{part}分部譜 PDF", instrument_id))
            page_start_value = _form_text(form, "pageStart")
            page_end_value = _form_text(form, "pageEnd")

            fallback = Path(str(getattr(part_field, "filename", "新樂譜"))).stem
            title_field = _form_text(form, "title")
            title = safe_title(title_field, fallback)
            youtube_url = _form_text(form, "youtubeUrl").strip()
            if youtube_url:
                parse_youtube_url(youtube_url)
            folder_id = _form_text(form, "folderId").strip() or None
            if folder_id:
                ensure_folder_accepts(folder_id, instrument_id)

            with tempfile.TemporaryDirectory(prefix="clarinet-upload-", dir=ROOT) as staging_directory:
                staged_part = Path(staging_directory) / "clarinet3-original.pdf"
                try:
                    source_page_count = store_selected_part_pdf(
                        part_field.file,
                        staged_part,
                        page_start_value,
                        page_end_value,
                    )
                except RuntimeError as error:
                    self.log_error("import PDF read failed: %s", error)
                    raise ValueError("無法讀取這份 PDF，請確認檔案沒有損壞或加密") from None
                page_start, page_end = parse_page_range(page_start_value, page_end_value, source_page_count)
                with staged_part.open("rb") as selected_pdf:
                    song_id = hashlib.file_digest(selected_pdf, "sha256").hexdigest()[:16]
                project = LIBRARY / song_id

                if (project / "manifest.json").is_file():
                    existing = load_manifest(project)
                    existing_instrument = song_instrument_id(existing)
                    if existing_instrument != instrument_id:
                        # The song id is the selected pages' hash: the same pages cannot be two songs.
                        existing_label = INSTRUMENTS[existing_instrument].label
                        raise ValueError(
                            f"這份 PDF 已經在「{existing_label}」曲庫裡，"
                            + with_part("不能再匯入成{part}；", instrument_id)
                            + f"請切換到「{existing_label}」找它"
                        )
                    assign_imported_song(song_id, folder_id, instrument_id, song_is_new=False)
                    updates: dict[str, Any] = {}
                    if title_field.strip():
                        updates["title"] = title
                    needs_part_processing = existing.get("status") in {"error", "cancelled"} or not existing.get("musicXml")
                    if needs_part_processing and existing.get("status") not in {"queued", "rendering", "recognizing"}:
                        try:
                            existing = queue_song_processing(project, **updates, statusText="重新開始本機處理…")
                        except RuntimeError as error:
                            self.log_error("import queue failed: %s", error)
                            raise ValueError("曲目仍在處理中，請稍後再試") from None
                        self.json_response({"song": normalize_manifest(project, existing), "existing": False, **youtube_library_fields(youtube_url)}, HTTPStatus.ACCEPTED)
                        return
                    if updates:
                        existing = save_manifest(project, **updates)
                    self.json_response({"song": normalize_manifest(project, existing), "existing": True, **youtube_library_fields(youtube_url)})
                    return

                # A previously rejected upload may have left an otherwise empty
                # hash directory. Reusing it lets the next valid selection recover
                # without requiring anyone to clean up files by hand.
                # FOLDERS_LOCK keeps a concurrent folder write from dropping the
                # new assignment while the song has no manifest yet.
                with FOLDERS_LOCK:
                    assign_imported_song(song_id, folder_id, instrument_id, song_is_new=True)
                    project.mkdir(parents=True, mode=0o775, exist_ok=True)
                    part_path = project / "clarinet3-original.pdf"
                    staged_part.replace(part_path)
                    os.chmod(part_path, 0o664)

                    manifest = {
                        "schemaVersion": 1,
                        "id": song_id,
                        "title": title,
                        "instrument": instrument_id,
                        "createdAt": now_iso(),
                        "updatedAt": now_iso(),
                        "status": "queued",
                        "statusText": "等待本機處理…",
                        "practiceStatus": DEFAULT_PRACTICE_STATUS,
                        "partPdf": part_path.name,
                        "sourcePageStart": page_start,
                        "sourcePageEnd": page_end,
                        "sourcePageCount": source_page_count,
                        "totalPdf": None,
                        "pageUrls": [],
                        "musicXml": None,
                        "hasBackgroundDraft": False,
                        "bpm": 76,
                        "error": None,
                    }
                    atomic_json(project / "manifest.json", manifest)
                try:
                    start_song_processing(project)
                except RuntimeError as error:
                    self.log_error("import queue failed: %s", error)
                    raise ValueError("曲目仍在處理中，請稍後再試") from None
                self.json_response({"song": normalize_manifest(project, manifest), "existing": False, **youtube_library_fields(youtube_url)}, HTTPStatus.ACCEPTED)
        except (ValueError, FolderError) as error:
            self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
        except Exception as error:
            self.log_error("import failed: %s: %s", type(error).__name__, error)
            self.json_response({"error": "無法處理這份上傳的 PDF，請確認檔案與欄位後再試"}, HTTPStatus.BAD_REQUEST)


def main() -> None:
    os.umask(0o002)
    LIBRARY.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(LIBRARY, 0o775)
    except PermissionError:
        # A shared library may belong to another account; existing group/ACL
        # write access is sufficient, without taking ownership of its scores.
        if not os.access(LIBRARY, os.W_OK | os.X_OK):
            raise
    ensure_shared_library_permissions()
    sweep_deleted_songs()
    recover_interrupted_jobs()
    server = ThreadingHTTPServer((HOST, PORT), PracticeHandler)
    threading.Thread(target=draw_missing_openings, daemon=True).start()
    print(f"{APP_NAME}：http://127.0.0.1:{PORT}/", flush=True)
    ipad_url = ipad_access_url(PORT)
    if ipad_url:
        print(f"iPad：{ipad_url}", flush=True)
    try:
        server.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
