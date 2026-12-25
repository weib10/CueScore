#!/usr/bin/env python3
"""Library folders: library/folders.json, its endpoints, and how songs interact with it.

Every rule in docs/phase3-plan-2026-12.md section 3 has a test here.  Folder
names are synthetic.
"""

from __future__ import annotations

import atexit
import hashlib
import http.client
import importlib.util
import json
import os
import re
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock


TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-folders-")
atexit.register(TEST_ROOT.cleanup)
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_server_folders", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)

SONG_A = "aaaaaaaaaaaaaaa1"
SONG_B = "bbbbbbbbbbbbbbb2"
SONG_LEGACY = "synth-song-01"  # older libraries have ids that are not 16 hex characters
HEX16 = re.compile(r"^[0-9a-f]{16}$")
VIDEO_ID = "synthVideo1"  # 11 characters, like a YouTube video id


def refuse_folder_rename() -> Any:
    """Make every rename fail the way Windows fails a folder rename while a file inside is open."""
    return mock.patch.object(server.os, "rename", side_effect=PermissionError(13, "simulated: a file is open"))


def stuck_rmtree(path: Any, ignore_errors: bool = False, **_: Any) -> None:
    """An rmtree that removes one file and then stops, like one that meets a file another process has open."""
    (Path(path) / "clarinet3.musicxml").unlink(missing_ok=True)
    if not ignore_errors:
        raise PermissionError(13, "simulated: a file is open")


def read_while_replaced(path: Path) -> str:
    """Read a file the server may be replacing: Windows refuses the open for that moment, so ask again."""
    deadline = time.monotonic() + 2
    while True:
        try:
            return path.read_text(encoding="utf-8")
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(.002)


class FoldersTestCase(unittest.TestCase):
    """A loopback server over a disposable library, plus helpers."""

    handler_cls: type = server.PracticeHandler

    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory(prefix="clarinet-folders-case-")
        self.addCleanup(self._temp.cleanup)
        self.root = Path(self._temp.name)
        self.library = self.root / "library"
        self.library.mkdir()
        (self.root / "public-site").mkdir()
        for target, value in (
            ("ROOT", self.root),
            ("SITE", self.root / "public-site"),
            ("LIBRARY", self.library),
            ("YOUTUBE_LIBRARY_FILE", self.root / "youtube-library.json"),
            ("ACCESS_TOKEN_FILE", self.root / "access-control.json"),
            ("_ACCESS_TOKEN", None),
        ):
            patcher = mock.patch.object(server, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), self.handler_cls)
        self.port = self.httpd.server_address[1]
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.folders_path = self.library / "folders.json"
        for song_id in (SONG_A, SONG_B, SONG_LEGACY):
            self.make_song(song_id)

    # -- helpers ---------------------------------------------------------
    def make_song(self, song_id: str) -> None:
        project = self.library / song_id
        project.mkdir(parents=True, exist_ok=True)
        (project / "manifest.json").write_text(json.dumps({
            "id": song_id,
            "title": f"曲目 {song_id[:4]}",
            "createdAt": "2026-01-01T00:00:00+00:00",
            "status": "confirmed",
            "musicXml": "clarinet3.musicxml",
            "pageUrls": [],
        }, ensure_ascii=False, indent=2), encoding="utf-8")

    def request(self, method: str, path: str, body: Any = None, *, raw: bytes | None = None,
                headers: dict[str, str] | None = None) -> tuple[int, Any]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            payload = raw if raw is not None else (json.dumps(body).encode("utf-8") if body is not None else None)
            sent = {"Content-Type": "application/json", **(headers or {})} if payload is not None else (headers or {})
            conn.request(method, path, payload, sent)
            response = conn.getresponse()
            text = response.read().decode("utf-8")
            return response.status, (json.loads(text) if text else None)
        finally:
            conn.close()

    def post(self, path: str, body: Any = None) -> tuple[int, Any]:
        return self.request("POST", path, {} if body is None else body)

    def create(self, name: str) -> str:
        status, payload = self.post("/api/folders/create", {"name": name})
        self.assertEqual(status, 200, payload)
        return payload["folders"][-1]["id"]

    def songs_payload(self) -> dict[str, Any]:
        status, payload = self.request("GET", "/api/songs")
        self.assertEqual(status, 200)
        return payload

    def stored(self) -> dict[str, Any]:
        return json.loads(self.folders_path.read_text(encoding="utf-8"))

    def write_folders_file(self, value: Any) -> None:
        self.folders_path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")

    def manifest_hashes(self) -> dict[str, str]:
        return {
            path.parent.name: hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(self.library.glob("*/manifest.json"))
        }

    def names(self, payload: dict[str, Any]) -> list[str]:
        return [folder["name"] for folder in payload["folders"]]


class FolderNameAndCreateTests(FoldersTestCase):
    def test_create_generates_a_server_side_id_and_appends_in_order(self) -> None:
        for name in ("合奏 A", "獨奏", "室內樂"):
            status, payload = self.post("/api/folders/create", {"name": name})
            self.assertEqual(status, 200)
        self.assertEqual(self.names(payload), ["合奏 A", "獨奏", "室內樂"])
        ids = [folder["id"] for folder in payload["folders"]]
        self.assertEqual(len(set(ids)), 3)
        for folder_id in ids:
            self.assertRegex(folder_id, HEX16)
        self.assertEqual(payload["assignments"], {})
        self.assertEqual(set(payload), {"folders", "assignments"})
        for folder in payload["folders"]:
            self.assertEqual(set(folder), {"id", "name", "createdAt", "instrument"})
            self.assertEqual(folder["instrument"], "clarinet3")  # none asked for
        # The file stores the same order, a schema version, and no "order" field.
        stored = self.stored()
        self.assertEqual(stored["schemaVersion"], 1)
        self.assertEqual([f["id"] for f in stored["folders"]], ids)
        self.assertTrue(all("order" not in folder for folder in stored["folders"]))

    def test_a_write_failure_answers_500_without_dropping_the_request(self) -> None:
        with mock.patch.object(server, "atomic_json", side_effect=OSError("locked by antivirus")):
            status, payload = self.post("/api/folders/create", {"name": "合奏 A"})
        self.assertEqual(status, 500)
        self.assertIn("error", payload)
        self.assertFalse((self.library / "folders.json").exists())

    def test_a_client_supplied_id_is_ignored(self) -> None:
        status, payload = self.post("/api/folders/create", {"name": "合奏 A", "id": "0123456789abcdef"})
        self.assertEqual(status, 200)
        self.assertNotEqual(payload["folders"][0]["id"], "0123456789abcdef")

    def test_names_are_trimmed_and_length_limited(self) -> None:
        status, payload = self.post("/api/folders/create", {"name": "  　合奏 A \t"})
        self.assertEqual(status, 200)
        self.assertEqual(payload["folders"][0]["name"], "合奏 A")
        status, payload = self.post("/api/folders/create", {"name": "字" * 40})
        self.assertEqual(status, 200)
        for bad in ("", "   ", "　", "字" * 41, None, 12, ["a"], "兩行\n名稱"):
            with self.subTest(name=bad):
                status, payload = self.post("/api/folders/create", {"name": bad})
                self.assertEqual(status, 400)
                self.assertIn("error", payload)
        status, payload = self.post("/api/folders/create", {})
        self.assertEqual(status, 400)
        self.assertEqual(len(self.stored()["folders"]), 2)

    def test_names_reject_angle_brackets_but_allow_ordinary_punctuation(self) -> None:
        for bad in ("<script>", "<script>alert(1)</script>", "a<b>c", "foo<", "foo>", "  <img>  "):
            with self.subTest(bad=bad):
                status, payload = self.post("/api/folders/create", {"name": bad})
                self.assertEqual(status, 400)
                self.assertIn("<", payload["error"])
                self.assertRegex(payload["error"], r"[一-鿿]")
        self.assertFalse(self.folders_path.exists())
        for ok in ("《合奏》", "Pop & Jazz", "O'Reilly \"Scores\""):
            with self.subTest(ok=ok):
                status, payload = self.post("/api/folders/create", {"name": ok})
                self.assertEqual(status, 200, payload)
        self.assertEqual(self.names(self.stored()), ["《合奏》", "Pop & Jazz", "O'Reilly \"Scores\""])

    def test_names_reject_nfkc_angle_bracket_lookalikes_on_create(self) -> None:
        lookalikes = ("\uFF1C", "\uFF1E", "\uFE64", "\uFE65")  # ＜ ＞ ﹤ ﹥
        mixed = "合奏\uFF1Cscript\uFF1E"
        # Unique surrounding text so a still-accepted lookalike cannot hide behind the
        # existing NFKC uniqueness rule ("已經有同名的資料夾").
        cases = [f"資料夾{index}{bracket}名稱" for index, bracket in enumerate(lookalikes)]
        for bad in (*cases, mixed):
            with self.subTest(bad=bad):
                status, payload = self.post("/api/folders/create", {"name": bad})
                self.assertEqual(status, 400, payload)
                self.assertIn("<", payload["error"])
                self.assertRegex(payload["error"], r"[一-鿿]")
        self.assertFalse(self.folders_path.exists())

    def test_names_reject_combining_solidus_overlays_on_create(self) -> None:
        overlay = "\u0338"  # COMBINING LONG SOLIDUS OVERLAY
        brackets = ("<", ">", "\uFF1C", "\uFF1E", "\uFE64", "\uFE65")
        cases = [f"資料夾{index}{bracket}{overlay}名稱" for index, bracket in enumerate(brackets)]
        # NFKD also decomposes precomposed ≮ / ≯ into < / > plus the overlay.
        cases.extend(("資料夾6\u226E名稱", "資料夾7\u226F名稱"))
        for bad in cases:
            with self.subTest(bad=bad):
                status, payload = self.post("/api/folders/create", {"name": bad})
                self.assertEqual(status, 400, payload)
                self.assertEqual(payload["error"], "資料夾名稱不能包含 < 或 >")
                self.assertRegex(payload["error"], r"[一-鿿]")
        self.assertFalse(self.folders_path.exists())

    def test_allowed_names_are_stored_unnormalized(self) -> None:
        original = "Ｅｎｓｅｍｂｌｅ　Ａ"
        status, payload = self.post("/api/folders/create", {"name": original})
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["folders"][0]["name"], original)
        self.assertEqual(self.stored()["folders"][0]["name"], original)
        self.assertEqual(server.folder_name_key(original), "ensemble a")

    def test_names_must_be_unique_under_nfkc_and_casefold(self) -> None:
        self.create("Ensemble A")
        for clash in ("ensemble a", "ENSEMBLE A", "Ｅｎｓｅｍｂｌｅ　Ａ", "  Ensemble A  "):
            with self.subTest(name=clash):
                status, payload = self.post("/api/folders/create", {"name": clash})
                self.assertEqual(status, 400)
                self.assertIn("同名", payload["error"])
        self.assertEqual(len(self.stored()["folders"]), 1)
        status, _ = self.post("/api/folders/create", {"name": "Ensemble B"})
        self.assertEqual(status, 200)

    def test_at_most_fifty_folders(self) -> None:
        for index in range(50):
            self.create(f"資料夾 {index}")
        status, payload = self.post("/api/folders/create", {"name": "第 51 個"})
        self.assertEqual(status, 400)
        self.assertIn("50", payload["error"])
        self.assertEqual(len(self.stored()["folders"]), 50)

    def test_error_bodies_are_chinese_json(self) -> None:
        status, payload = self.post("/api/folders/create", {"name": ""})
        self.assertEqual(status, 400)
        self.assertRegex(payload["error"], r"[一-鿿]")


class FolderRenameDeleteReorderTests(FoldersTestCase):
    def test_rename_keeps_id_order_and_assignments(self) -> None:
        first, second = self.create("合奏 A"), self.create("獨奏")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": first})
        status, payload = self.post(f"/api/folders/{first}/rename", {"name": "  合奏 B "})
        self.assertEqual(status, 200)
        self.assertEqual(self.names(payload), ["合奏 B", "獨奏"])
        self.assertEqual([f["id"] for f in payload["folders"]], [first, second])
        self.assertEqual(payload["assignments"], {SONG_A: first})

    def test_rename_rules(self) -> None:
        first, second = self.create("合奏 A"), self.create("獨奏")
        status, payload = self.post(f"/api/folders/{first}/rename", {"name": "獨奏"})
        self.assertEqual(status, 400)
        self.assertIn("同名", payload["error"])
        status, _ = self.post(f"/api/folders/{first}/rename", {"name": "ＡＡ"})
        self.assertEqual(status, 200)
        # Changing only the case or width of its own name is not a clash.
        status, payload = self.post(f"/api/folders/{first}/rename", {"name": "aa"})
        self.assertEqual(status, 200)
        self.assertEqual(payload["folders"][0]["name"], "aa")
        for bad in ("", "字" * 41, None, "<script>", "a>b"):
            status, _ = self.post(f"/api/folders/{first}/rename", {"name": bad})
            self.assertEqual(status, 400)
        lookalikes = ("\uFF1C", "\uFF1E", "\uFE64", "\uFE65")  # ＜ ＞ ﹤ ﹥
        rename_cases = [f"改名{index}{bracket}" for index, bracket in enumerate(lookalikes)]
        for bad in (*rename_cases, "合奏\uFF1Cscript\uFF1E"):
            with self.subTest(bad=bad):
                status, payload = self.post(f"/api/folders/{first}/rename", {"name": bad})
                self.assertEqual(status, 400, payload)
                self.assertIn("<", payload["error"])
                self.assertRegex(payload["error"], r"[一-鿿]")
        overlay = "\u0338"  # COMBINING LONG SOLIDUS OVERLAY
        overlay_brackets = ("<", ">", "\uFF1C", "\uFF1E", "\uFE64", "\uFE65")
        overlay_cases = [f"改名{index}{bracket}{overlay}" for index, bracket in enumerate(overlay_brackets)]
        overlay_cases.extend(("改名6\u226E", "改名7\u226F"))
        for bad in overlay_cases:
            with self.subTest(bad=bad):
                status, payload = self.post(f"/api/folders/{first}/rename", {"name": bad})
                self.assertEqual(status, 400, payload)
                self.assertEqual(payload["error"], "資料夾名稱不能包含 < 或 >")
                self.assertRegex(payload["error"], r"[一-鿿]")
        status, payload = self.post("/api/folders/ffffffffffffffff/rename", {"name": "新名字"})
        self.assertEqual(status, 404)
        self.assertIn("error", payload)
        self.assertEqual(self.names(self.stored()), ["aa", "獨奏"])

    def test_delete_removes_the_folder_and_its_assignments_but_never_a_song(self) -> None:
        keep, remove = self.create("合奏 A"), self.create("獨奏")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": keep})
        self.post(f"/api/songs/{SONG_B}/folder", {"folderId": remove})
        self.post(f"/api/songs/{SONG_LEGACY}/folder", {"folderId": remove})
        before_files = sorted(path.name for path in self.library.iterdir())
        status, payload = self.post(f"/api/folders/{remove}/delete", {})
        self.assertEqual(status, 200)
        self.assertEqual([f["id"] for f in payload["folders"]], [keep])
        self.assertEqual(payload["assignments"], {SONG_A: keep})
        self.assertEqual(self.stored()["assignments"], {SONG_A: keep})
        self.assertEqual(sorted(path.name for path in self.library.iterdir()), before_files)
        for song_id in (SONG_A, SONG_B, SONG_LEGACY):
            self.assertTrue((self.library / song_id / "manifest.json").is_file())
        listed = {song["id"] for song in self.songs_payload()["songs"]}
        self.assertEqual(listed, {SONG_A, SONG_B, SONG_LEGACY})

    def test_delete_unknown_folder_is_404(self) -> None:
        self.create("合奏 A")
        status, payload = self.post("/api/folders/ffffffffffffffff/delete", {})
        self.assertEqual(status, 404)
        self.assertIn("error", payload)
        self.assertEqual(len(self.stored()["folders"]), 1)

    def test_reorder_accepts_only_an_exact_permutation(self) -> None:
        ids = [self.create(name) for name in ("合奏 A", "獨奏", "室內樂")]
        status, payload = self.post("/api/folders/reorder", {"ids": [ids[2], ids[0], ids[1]]})
        self.assertEqual(status, 200)
        self.assertEqual([f["id"] for f in payload["folders"]], [ids[2], ids[0], ids[1]])
        self.assertEqual(self.names(payload), ["室內樂", "合奏 A", "獨奏"])
        order = [f["id"] for f in self.stored()["folders"]]
        for bad in (
            [ids[0], ids[1]],                       # missing one
            [*ids, "ffffffffffffffff"],             # extra unknown id
            [ids[0], ids[0], ids[1]],               # duplicate, right length
            [ids[0], ids[1], "ffffffffffffffff"],   # one swapped for an unknown id
            [],
            "not a list",
            None,
            [ids[0], ids[1], 7],
        ):
            with self.subTest(ids=bad):
                status, payload = self.post("/api/folders/reorder", {"ids": bad})
                self.assertEqual(status, 400)
                self.assertIn("error", payload)
                self.assertEqual([f["id"] for f in self.stored()["folders"]], order)
        status, _ = self.post("/api/folders/reorder", {})
        self.assertEqual(status, 400)

    def test_reorder_keeps_assignments(self) -> None:
        first, second = self.create("合奏 A"), self.create("獨奏")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": second})
        status, payload = self.post("/api/folders/reorder", {"ids": [second, first]})
        self.assertEqual(status, 200)
        self.assertEqual(payload["assignments"], {SONG_A: second})

    def test_unknown_folder_action_is_404(self) -> None:
        folder = self.create("合奏 A")
        for path in ("/api/folders/nope", f"/api/folders/{folder}/explode", f"/api/folders/{folder}"):
            with self.subTest(path=path):
                status, _ = self.post(path, {})
                self.assertEqual(status, 404)


class SongFolderAssignmentTests(FoldersTestCase):
    def test_assign_move_and_clear(self) -> None:
        first, second = self.create("合奏 A"), self.create("獨奏")
        status, payload = self.post(f"/api/songs/{SONG_A}/folder", {"folderId": first})
        self.assertEqual(status, 200)
        self.assertEqual(payload["assignments"], {SONG_A: first})
        status, payload = self.post(f"/api/songs/{SONG_A}/folder", {"folderId": second})
        self.assertEqual(payload["assignments"], {SONG_A: second})
        status, payload = self.post(f"/api/songs/{SONG_LEGACY}/folder", {"folderId": first})
        self.assertEqual(status, 200)
        self.assertEqual(payload["assignments"], {SONG_A: second, SONG_LEGACY: first})
        status, payload = self.post(f"/api/songs/{SONG_A}/folder", {"folderId": None})
        self.assertEqual(status, 200)
        self.assertEqual(payload["assignments"], {SONG_LEGACY: first})
        self.assertEqual(self.stored()["assignments"], {SONG_LEGACY: first})

    def test_rejects_unknown_folder_unknown_song_and_bad_bodies(self) -> None:
        folder = self.create("合奏 A")
        status, payload = self.post(f"/api/songs/{SONG_A}/folder", {"folderId": "ffffffffffffffff"})
        self.assertEqual(status, 404)
        self.assertIn("error", payload)
        status, _ = self.post("/api/songs/cccccccccccccccc/folder", {"folderId": folder})
        self.assertEqual(status, 404)
        status, _ = self.post(f"/api/songs/{SONG_A}/folder", {})
        self.assertEqual(status, 400)
        status, _ = self.post(f"/api/songs/{SONG_A}/folder", {"folderId": 5})
        self.assertEqual(status, 400)
        self.assertEqual(self.stored()["assignments"], {})

    def test_a_song_directory_without_a_manifest_is_not_a_song(self) -> None:
        folder = self.create("合奏 A")
        (self.library / "dddddddddddddddd").mkdir()
        status, _ = self.post("/api/songs/dddddddddddddddd/folder", {"folderId": folder})
        self.assertEqual(status, 404)


class SongsListingContractTests(FoldersTestCase):
    def test_songs_response_gains_filtered_folders_and_keeps_the_old_keys(self) -> None:
        payload = self.songs_payload()
        self.assertEqual(payload["folders"], {"folders": [], "assignments": {}})
        self.assertNotIn("foldersError", payload)
        for key in ("songs", "canWrite", "canControlHost", "pairingCode", "port", "ipadUrl", "youtubeLibrary"):
            self.assertIn(key, payload)
        folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": folder})
        payload = self.songs_payload()
        self.assertEqual(set(payload["folders"]), {"folders", "assignments"})
        self.assertEqual(payload["folders"]["folders"][0]["name"], "合奏 A")
        self.assertEqual(payload["folders"]["assignments"], {SONG_A: folder})
        self.assertNotIn("foldersError", payload)

    def test_a_missing_file_means_no_folders_and_is_not_created_by_reading(self) -> None:
        self.assertFalse(self.folders_path.exists())
        self.songs_payload()
        self.assertFalse(self.folders_path.exists())

    def test_stale_assignments_are_filtered_on_read_and_cleaned_on_the_next_write(self) -> None:
        folder = self.create("合奏 A")
        self.write_folders_file({
            "schemaVersion": 1,
            "folders": self.stored()["folders"],
            "assignments": {
                SONG_A: folder,                       # fine
                SONG_B: "ffffffffffffffff",           # unknown folder
                "eeeeeeeeeeeeeeee": folder,           # unknown song
                "../escape": folder,                  # never a song
            },
        })
        payload = self.songs_payload()
        self.assertEqual(payload["folders"]["assignments"], {SONG_A: folder})
        self.assertNotIn("foldersError", payload)
        # Reading does not rewrite the file...
        self.assertEqual(len(self.stored()["assignments"]), 4)
        # ...the next write does.
        status, payload = self.post("/api/folders/create", {"name": "獨奏"})
        self.assertEqual(status, 200)
        self.assertEqual(payload["assignments"], {SONG_A: folder})
        self.assertEqual(self.stored()["assignments"], {SONG_A: folder})

    def test_assignments_of_a_deleted_song_directory_do_not_reappear(self) -> None:
        folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": folder})
        import shutil
        shutil.rmtree(self.library / SONG_A)
        self.assertEqual(self.songs_payload()["folders"]["assignments"], {})


class BrokenFileTests(FoldersTestCase):
    BAD_FILES: tuple[tuple[str, bytes], ...] = (
        ("not json", b"{ this is not json"),
        ("empty", b""),
        ("not utf-8", b"\xff\xfe\x00bad"),
        ("a list", b"[]"),
        ("wrong schema version", json.dumps({"schemaVersion": 2, "folders": [], "assignments": {}}).encode()),
        ("missing schema version", json.dumps({"folders": [], "assignments": {}}).encode()),
        ("folders not a list", json.dumps({"schemaVersion": 1, "folders": {}, "assignments": {}}).encode()),
        ("assignments not an object", json.dumps({"schemaVersion": 1, "folders": [], "assignments": []}).encode()),
        ("folder without a valid id", json.dumps({
            "schemaVersion": 1, "folders": [{"id": "x", "name": "合奏 A", "createdAt": "t"}], "assignments": {},
        }).encode()),
        ("duplicate folder ids", json.dumps({"schemaVersion": 1, "folders": [
            {"id": "0123456789abcdef", "name": "合奏 A", "createdAt": "t"},
            {"id": "0123456789abcdef", "name": "獨奏", "createdAt": "t"},
        ], "assignments": {}}).encode()),
        ("assignment value not a string", json.dumps({
            "schemaVersion": 1, "folders": [], "assignments": {SONG_A: 3},
        }).encode()),
    )

    def broken_files(self) -> list[Path]:
        return sorted(self.library.glob("folders.json.broken-*"))

    def test_reads_behave_as_no_folders_and_report_an_error(self) -> None:
        for label, content in self.BAD_FILES:
            with self.subTest(file=label):
                self.folders_path.write_bytes(content)
                payload = self.songs_payload()
                self.assertEqual(payload["folders"], {"folders": [], "assignments": {}})
                self.assertIsInstance(payload["foldersError"], str)
                self.assertRegex(payload["foldersError"], r"[一-鿿]")
                self.assertEqual({song["id"] for song in payload["songs"]}, {SONG_A, SONG_B, SONG_LEGACY})
                # Reading never touches the file.
                self.assertEqual(self.folders_path.read_bytes(), content)
                self.assertEqual(self.broken_files(), [])

    def test_the_next_write_renames_the_bad_file_aside_then_starts_fresh(self) -> None:
        for label, content in self.BAD_FILES:
            with self.subTest(file=label):
                for old in self.broken_files():
                    old.unlink()
                self.folders_path.write_bytes(content)
                status, payload = self.post("/api/folders/create", {"name": "合奏 A"})
                self.assertEqual(status, 200)
                self.assertEqual(self.names(payload), ["合奏 A"])
                kept = self.broken_files()
                self.assertEqual(len(kept), 1)
                self.assertRegex(kept[0].name, r"^folders\.json\.broken-\d{8}T\d{6}Z")
                self.assertEqual(kept[0].read_bytes(), content)  # byte-for-byte, never overwritten
                self.assertEqual(self.names(self.stored()), ["合奏 A"])
                self.assertNotIn("foldersError", self.songs_payload())
                self.folders_path.unlink()

    def test_a_rejected_write_leaves_the_bad_file_where_it_is(self) -> None:
        self.folders_path.write_bytes(b"{ broken")
        status, _ = self.post("/api/folders/create", {"name": ""})
        self.assertEqual(status, 400)
        status, _ = self.post(f"/api/songs/{SONG_A}/folder", {"folderId": "ffffffffffffffff"})
        self.assertEqual(status, 404)
        self.assertEqual(self.folders_path.read_bytes(), b"{ broken")
        self.assertEqual(self.broken_files(), [])

    def test_two_breakages_in_a_row_keep_both_copies(self) -> None:
        self.folders_path.write_bytes(b"first bad")
        self.create("合奏 A")
        self.folders_path.write_bytes(b"second bad")
        self.create("合奏 B")
        contents = sorted(path.read_bytes() for path in self.broken_files())
        self.assertEqual(contents, [b"first bad", b"second bad"])

    def test_deleting_a_song_does_not_move_a_bad_file(self) -> None:
        self.folders_path.write_bytes(b"{ broken")
        status, _ = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual(status, 200)
        self.assertEqual(self.folders_path.read_bytes(), b"{ broken")
        self.assertEqual(self.broken_files(), [])


class SongDeletionTests(FoldersTestCase):
    def test_deleting_a_song_removes_its_assignment_from_the_file(self) -> None:
        folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": folder})
        self.post(f"/api/songs/{SONG_B}/folder", {"folderId": folder})
        status, _ = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual(status, 200)
        self.assertFalse((self.library / SONG_A).exists())
        self.assertEqual(self.stored()["assignments"], {SONG_B: folder})
        self.assertEqual(len(self.stored()["folders"]), 1)  # the folder stays

    def test_a_failed_cleanup_does_not_fail_the_delete(self) -> None:
        folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": folder})
        with mock.patch.object(server, "clear_song_folder", side_effect=OSError("disk full")):
            status, payload = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual(status, 200, payload)
        self.assertFalse((self.library / SONG_A).exists())

    def test_a_failed_delete_keeps_the_assignment(self) -> None:
        folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": folder})
        with refuse_folder_rename():
            status, _ = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual(status, 409)
        self.assertEqual(self.stored()["assignments"], {SONG_A: folder})

    def test_a_delete_waits_for_a_listing_that_is_reading_the_manifest(self) -> None:
        # GET /api/songs reads every manifest.json.  Windows cannot remove a file while another
        # handle has it open, so a delete that ran into a listing failed half-way: 409, some of the
        # song's files gone, its manifest left behind and the song still listed.
        holding, release = threading.Event(), threading.Event()
        original = server.load_manifest
        results: dict[str, Any] = {}

        def slow_load(project: Path, **_: Any) -> dict[str, Any]:
            if project.name != SONG_A:
                return original(project)
            with (project / "manifest.json").open("rb") as handle:
                holding.set()
                release.wait(10)
                return json.loads(handle.read().decode("utf-8"))

        with mock.patch.object(server, "load_manifest", slow_load):
            lister = threading.Thread(target=lambda: results.setdefault("songs", server.list_songs()[0]))
            lister.start()
            self.assertTrue(holding.wait(10))
            deleter = threading.Thread(
                target=lambda: results.setdefault("delete", self.post(f"/api/songs/{SONG_A}/delete", {})),
            )
            deleter.start()
            deleter.join(0.5)
            finished_early = not deleter.is_alive()
            release.set()
            deleter.join(15)
            lister.join(15)
        self.assertFalse(finished_early, f"the delete did not wait for the listing: {results.get('delete')}")
        self.assertEqual(results["delete"], (200, {"ok": True}))
        self.assertFalse((self.library / SONG_A).exists())
        self.assertIn(SONG_A, [song["id"] for song in results["songs"]])

    def test_delete_song_never_holds_the_youtube_lock_while_clearing(self) -> None:
        folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": folder})
        observed: list[bool] = []

        def probe(song_id: str) -> None:
            result: list[bool] = []

            def other_thread() -> None:
                acquired = server.YOUTUBE_LOCK.acquire(blocking=False)
                result.append(acquired)
                if acquired:
                    server.YOUTUBE_LOCK.release()

            thread = threading.Thread(target=other_thread)
            thread.start()
            thread.join(5)
            observed.append(result == [True])

        with mock.patch.object(server, "clear_song_folder", side_effect=probe):
            server.delete_song(self.library / SONG_A)
        self.assertEqual(observed, [True])


class AllOrNothingDeleteTests(FoldersTestCase):
    """A delete either removes the song for good or changes nothing at all."""

    def setUp(self) -> None:
        super().setUp()
        project = self.library / SONG_A
        (project / "pages").mkdir()
        (project / "pages" / "page-1.png").write_bytes(b"\x89PNG synthetic page")
        (project / "clarinet3-original.pdf").write_bytes(b"%PDF-1.4 synthetic\n%%EOF\n")
        (project / "clarinet3.musicxml").write_text("<score-partwise/>", encoding="utf-8")
        self.folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_A}/folder", {"folderId": self.folder})
        server.save_youtube_library({
            "schemaVersion": 1, "playlist": None, "playlistVideoIds": [], "standaloneVideoIds": [VIDEO_ID],
            "videos": {VIDEO_ID: {"songId": SONG_A, "title": "合成影片", "segments": [{
                "id": "s1", "name": "片段", "startSeconds": 1, "endSeconds": 5,
                "scoreStartOccurrenceId": "m1", "scoreEndOccurrenceId": "m4",
            }]}},
        })
        self.youtube_path = self.root / "youtube-library.json"

    def snapshot(self, project: Path) -> dict[str, str]:
        return {
            path.relative_to(project).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(project.rglob("*")) if path.is_file()
        }

    def status_of(self, method: str, path: str) -> int:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            conn.request(method, path, b"{}" if method == "POST" else None,
                         {"Content-Type": "application/json"} if method == "POST" else {})
            response = conn.getresponse()
            response.read()
            return response.status
        finally:
            conn.close()

    def listed(self) -> list[str]:
        return [song["id"] for song in self.songs_payload()["songs"]]

    def leftovers(self) -> list[Path]:
        return sorted(path for path in self.library.iterdir() if path.name.startswith(".deleting-"))

    def assert_not_addressable(self, name: str) -> None:
        self.assertEqual(self.status_of("GET", f"/library/{name}/pages/page-1.png"), 404)
        self.assertEqual(self.status_of("GET", f"/library/{name}/manifest.json"), 404)
        self.assertEqual(self.status_of("POST", f"/api/songs/{name}/practice"), 404)

    def delete_with_a_stuck_leftover(self, song_id: str) -> Path:
        before = set(self.leftovers())
        with mock.patch.object(server.shutil, "rmtree", stuck_rmtree):
            status, payload = self.post(f"/api/songs/{song_id}/delete", {})
        self.assertEqual(status, 200, payload)
        (leftover,) = set(self.leftovers()) - before
        return leftover

    def test_a_song_with_a_file_held_open_is_refused_and_left_whole(self) -> None:
        project = self.library / SONG_A
        files, youtube, folders = self.snapshot(project), self.youtube_path.read_bytes(), self.folders_path.read_bytes()
        if os.name == "nt":
            # A device loading the song keeps its page image open while the server sends it.
            holder = (project / "pages" / "page-1.png").open("rb")
            refusal = holder
        else:  # elsewhere a rename succeeds with files open, so the refusal is simulated
            holder, refusal = None, refuse_folder_rename()
        with refusal:
            status, payload = self.post(f"/api/songs/{SONG_A}/delete", {})
        if holder is not None:
            self.assertTrue(holder.closed)
        self.assertEqual(status, 409, payload)
        self.assertIn("使用中", payload["error"])
        self.assertNotIn("WinError", payload["error"])
        self.assertEqual(self.snapshot(project), files)
        self.assertEqual(self.youtube_path.read_bytes(), youtube)
        self.assertEqual(self.folders_path.read_bytes(), folders)
        self.assertIn(SONG_A, self.listed())
        self.assertEqual(self.status_of("GET", f"/library/{SONG_A}/pages/page-1.png"), 200)
        self.assertEqual(self.leftovers(), [])

        status, payload = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual((status, payload), (200, {"ok": True}))
        self.assertNotIn(SONG_A, self.listed())
        self.assertFalse(project.exists())
        self.assertEqual(self.leftovers(), [])
        self.assertIsNone(server.load_youtube_library()["videos"][VIDEO_ID]["songId"])
        self.assertNotIn(SONG_A, self.stored()["assignments"])

    def test_a_failed_youtube_update_puts_the_song_back(self) -> None:
        project = self.library / SONG_A
        files, youtube, folders = self.snapshot(project), self.youtube_path.read_bytes(), self.folders_path.read_bytes()
        with mock.patch.object(server, "save_youtube_library", side_effect=OSError("disk full")):
            status, payload = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual(status, 409)
        self.assertEqual(payload["error"], server.SONG_YOUTUBE_SAVE_FAILED_MESSAGE)
        self.assertEqual(self.snapshot(project), files)
        self.assertEqual(self.youtube_path.read_bytes(), youtube)
        self.assertEqual(self.folders_path.read_bytes(), folders)
        self.assertIn(SONG_A, self.listed())
        self.assertEqual(self.leftovers(), [])

    def test_a_song_that_cannot_be_put_back_is_deleted_for_good(self) -> None:
        # The YouTube update fails and the rename back fails too: the song is already out of the
        # library, so the delete is finished rather than reported as "nothing changed".
        original_rename = os.rename
        calls: list[str] = []

        def rename_once(source: Any, target: Any) -> None:
            calls.append(Path(target).name)
            if len(calls) > 1:
                raise PermissionError(13, "simulated: a file is open")
            original_rename(source, target)

        with mock.patch.object(server, "save_youtube_library", side_effect=OSError("disk full")), \
             mock.patch.object(server.os, "rename", rename_once):
            status, payload = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual((status, payload), (200, {"ok": True}))
        self.assertEqual(calls[1], SONG_A)  # it did try to put the song back
        self.assertNotIn(SONG_A, self.listed())
        self.assertFalse((self.library / SONG_A).exists())
        self.assertEqual(self.leftovers(), [])
        self.assertIsNone(server.load_youtube_library()["videos"][VIDEO_ID]["songId"])

    def test_a_leftover_that_cannot_be_removed_still_counts_as_deleted(self) -> None:
        leftover = self.delete_with_a_stuck_leftover(SONG_A)
        self.assertTrue(leftover.is_dir())
        self.assertFalse((leftover / "manifest.json").exists())
        self.assertNotIn(SONG_A, self.listed())
        self.assertFalse((self.library / SONG_A).exists())
        self.assert_not_addressable(SONG_A)
        self.assert_not_addressable(leftover.name)
        self.assertNotIn(SONG_A, self.stored()["assignments"])

        # The next delete sweeps it.
        status, _ = self.post(f"/api/songs/{SONG_B}/delete", {})
        self.assertEqual(status, 200)
        self.assertEqual(self.leftovers(), [])

        # And so does the server's start.
        self.delete_with_a_stuck_leftover(SONG_LEGACY)
        fake_server = mock.Mock()
        fake_server.serve_forever.side_effect = KeyboardInterrupt
        with mock.patch.object(server, "ThreadingHTTPServer", return_value=fake_server), \
             mock.patch("builtins.print"):
            server.main()
        self.assertEqual(self.leftovers(), [])

    def test_a_leftover_with_a_manifest_is_never_a_song(self) -> None:
        leftover = self.library / f".deleting-{SONG_B}-{'0' * 32}"
        leftover.mkdir()
        manifest = json.dumps({"title": "殘留", "status": "recognizing", "createdAt": "2026-01-02T00:00:00+00:00"})
        (leftover / "manifest.json").write_text(manifest, encoding="utf-8")
        (leftover / "pages").mkdir()
        (leftover / "pages" / "page-1.png").write_bytes(b"\x89PNG synthetic page")

        self.assertNotIn(leftover.name, self.listed())
        self.assertNotIn(leftover.name, [song["id"] for song in server.list_songs()[0]])
        server.recover_interrupted_jobs()
        self.assertEqual((leftover / "manifest.json").read_text(encoding="utf-8"), manifest)
        self.assert_not_addressable(leftover.name)
        self.assertEqual(self.status_of("POST", f"/api/songs/{leftover.name}/delete"), 404)
        self.assertFalse(server.song_has_manifest(leftover.name))
        status, _ = self.post("/api/youtube/bind", {"videoId": VIDEO_ID, "songId": leftover.name})
        self.assertNotEqual(status, 200)

    def test_the_sweep_leaves_real_songs_and_other_folders_alone(self) -> None:
        keep = {
            "notes": "dir", f".deleting-{SONG_B}": "dir", f".deleting-{SONG_B}-{'a' * 31}": "dir",
            f".deleting-{SONG_B}-{'A' * 32}": "dir", f".deleting-{SONG_B}-{'b' * 32}.txt": "dir",
            f".deleting-{SONG_B}-{'c' * 32}": "file", f"x.deleting-{SONG_B}-{'d' * 32}": "dir",
        }
        for name, kind in keep.items():
            if kind == "dir":
                (self.library / name).mkdir()
                (self.library / name / "keep.txt").write_text("synthetic", encoding="utf-8")
            else:
                (self.library / name).write_text("synthetic", encoding="utf-8")
        doomed = self.library / f".deleting-{SONG_B}-{'e' * 32}"
        doomed.mkdir()
        (doomed / "keep.txt").write_text("synthetic", encoding="utf-8")
        songs = self.snapshot(self.library / SONG_A), self.snapshot(self.library / SONG_B)

        server.sweep_deleted_songs()

        self.assertFalse(doomed.exists())
        for name in keep:
            self.assertTrue((self.library / name).exists(), name)
        self.assertEqual((self.snapshot(self.library / SONG_A), self.snapshot(self.library / SONG_B)), songs)
        self.assertEqual(set(self.listed()), {SONG_A, SONG_B, SONG_LEGACY})


class LockDisciplineTests(FoldersTestCase):
    def run_in_thread(self, function: Any, timeout: float = 10) -> bool:
        done = threading.Event()

        def target() -> None:
            function()
            done.set()

        threading.Thread(target=target, daemon=True).start()
        return done.wait(timeout)

    def test_folders_lock_is_a_reentrant_lock_separate_from_the_manifest_lock(self) -> None:
        self.assertIs(type(server.FOLDERS_LOCK), type(threading.RLock()))
        self.assertIsNot(server.FOLDERS_LOCK, server.MANIFEST_LOCK)
        self.assertIsNot(server.FOLDERS_LOCK, server.YOUTUBE_LOCK)

    def test_folder_writes_do_not_need_the_manifest_or_youtube_lock(self) -> None:
        with server.MANIFEST_LOCK, server.YOUTUBE_LOCK:
            self.assertTrue(self.run_in_thread(lambda: server.create_folder("合奏 A")))
            folder = server.load_folders()[0]["folders"][0]["id"]
            self.assertTrue(self.run_in_thread(lambda: server.set_song_folder(SONG_A, {"folderId": None})))
            self.assertTrue(self.run_in_thread(lambda: server.clear_song_folder(SONG_A)))
        # Putting a song in a folder first reads the song's instrument, under MANIFEST_LOCK alone.
        with server.YOUTUBE_LOCK:
            self.assertTrue(self.run_in_thread(lambda: server.set_song_folder(SONG_A, {"folderId": folder})))

    def test_manifest_writes_do_not_need_the_folders_lock(self) -> None:
        with server.FOLDERS_LOCK:
            self.assertTrue(self.run_in_thread(lambda: server.save_manifest(self.library / SONG_A, bpm=90)))
            self.assertTrue(self.run_in_thread(lambda: server.list_songs()))


class ManifestsStayUntouchedTests(FoldersTestCase):
    def test_every_folder_operation_leaves_every_manifest_byte_identical(self) -> None:
        baseline = self.manifest_hashes()
        self.assertEqual(set(baseline), {SONG_A, SONG_B, SONG_LEGACY})
        first = self.create("合奏 A")
        self.assertEqual(self.manifest_hashes(), baseline)
        second = self.create("獨奏")
        self.assertEqual(self.manifest_hashes(), baseline)
        steps = [
            ("POST", f"/api/songs/{SONG_A}/folder", {"folderId": first}),
            ("POST", f"/api/songs/{SONG_B}/folder", {"folderId": second}),
            ("POST", f"/api/songs/{SONG_LEGACY}/folder", {"folderId": second}),
            ("POST", f"/api/songs/{SONG_B}/folder", {"folderId": None}),
            ("POST", f"/api/folders/{first}/rename", {"name": "合奏 B"}),
            ("POST", "/api/folders/reorder", {"ids": [second, first]}),
            ("GET", "/api/songs", None),
            ("POST", f"/api/folders/{second}/delete", {}),
            ("POST", f"/api/folders/{first}/delete", {}),
        ]
        for method, path, body in steps:
            with self.subTest(step=f"{method} {path}"):
                status, _ = self.request(method, path, body)
                self.assertEqual(status, 200)
                self.assertEqual(self.manifest_hashes(), baseline)
        # Also across a broken file recovery.
        self.folders_path.write_bytes(b"{ broken")
        self.create("室內樂")
        self.assertEqual(self.manifest_hashes(), baseline)
        for path in self.library.glob("*/*"):
            self.assertNotEqual(path.name, "folders.json")


class ConcurrencyTests(FoldersTestCase):
    def run_all(self, jobs: list[Any]) -> list[BaseException]:
        errors: list[BaseException] = []
        gate = threading.Barrier(len(jobs))

        def wrap(job: Any) -> Any:
            def run() -> None:
                try:
                    gate.wait(10)
                    job()
                except BaseException as error:  # noqa: BLE001 - report every failure
                    errors.append(error)
            return run

        threads = [threading.Thread(target=wrap(job)) for job in jobs]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(60)
        return errors

    def test_parallel_creates_all_land_and_the_file_stays_valid(self) -> None:
        count = 24
        jobs = [lambda n=n: self.create(f"資料夾 {n}") for n in range(count)]
        self.assertEqual(self.run_all(jobs), [])
        stored = self.stored()
        self.assertEqual(sorted(self.names(stored)), sorted(f"資料夾 {n}" for n in range(count)))
        self.assertEqual(len({folder["id"] for folder in stored["folders"]}), count)

    def test_parallel_assignments_renames_and_creates_leave_a_consistent_file(self) -> None:
        folders = [self.create(f"起始 {n}") for n in range(4)]
        songs = [f"{n:016x}" for n in range(1, 13)]
        for song_id in songs:
            self.make_song(song_id)
        jobs: list[Any] = []
        for index, song_id in enumerate(songs):
            jobs.append(lambda s=song_id, f=folders[index % 4]: self.post(f"/api/songs/{s}/folder", {"folderId": f}))
        for index in range(6):
            jobs.append(lambda n=index: self.create(f"新增 {n}"))
        for index, folder in enumerate(folders):
            jobs.append(lambda f=folder, n=index: self.post(f"/api/folders/{f}/rename", {"name": f"改名 {n}"}))
        self.assertEqual(self.run_all(jobs), [])
        stored = self.stored()
        self.assertEqual(stored["schemaVersion"], 1)
        self.assertEqual(len(stored["folders"]), 10)
        self.assertEqual(
            stored["assignments"],
            {song_id: folders[index % 4] for index, song_id in enumerate(songs)},
        )
        self.assertEqual(self.names(stored)[:4], ["改名 0", "改名 1", "改名 2", "改名 3"])
        self.assertNotIn("foldersError", self.songs_payload())

    def test_readers_never_see_a_torn_file_while_writers_run(self) -> None:
        stop = threading.Event()
        problems: list[str] = []

        def reader() -> None:
            while not stop.is_set():
                try:
                    if self.folders_path.exists():
                        json.loads(read_while_replaced(self.folders_path))
                    payload = self.songs_payload()
                    if "foldersError" in payload:
                        problems.append(payload["foldersError"])
                except (OSError, ValueError) as error:  # a torn read would raise JSONDecodeError
                    if not isinstance(error, FileNotFoundError):
                        problems.append(repr(error))

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()
        try:
            errors = self.run_all([lambda n=n: self.create(f"資料夾 {n}") for n in range(15)])
        finally:
            stop.set()
            thread.join(10)
        self.assertEqual(errors, [])
        self.assertEqual(problems, [])
        self.assertEqual(len(self.stored()["folders"]), 15)


class _SocketEndpointProxy:
    def __init__(self, real_socket: Any, local_ip: str) -> None:
        self._socket = real_socket
        self._local_ip = local_ip

    def getsockname(self) -> tuple[str, int]:
        _, port = self._socket.getsockname()
        return (self._local_ip, port)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._socket, name)


class AccessTests(FoldersTestCase):
    class LanHandler(server.PracticeHandler):
        """An unpaired device on the home network: may connect, may not write."""

        def setup(self) -> None:
            super().setup()
            self.client_address = ("192.168.0.88", self.client_address[1])
            self.connection = _SocketEndpointProxy(self.connection, "192.168.0.10")

    handler_cls = LanHandler

    def test_folder_endpoints_require_write_access(self) -> None:
        headers = {"Host": f"192.168.0.10:{self.port}"}
        folder_path = "/api/folders/0123456789abcdef"
        for path in (
            "/api/folders/create", "/api/folders/reorder", f"{folder_path}/rename", f"{folder_path}/delete",
            f"/api/songs/{SONG_A}/folder",
        ):
            with self.subTest(path=path):
                status, payload = self.request("POST", path, {"name": "合奏 A", "ids": [], "folderId": None}, headers=headers)
                self.assertEqual(status, 403, payload)
                self.assertIn("error", payload)
        self.assertFalse(self.folders_path.exists())


class ImportTestCase(FoldersTestCase):
    """Imports a synthetic PDF; the recognition an import starts is only recorded."""

    PDF = b"%PDF-1.4\nsynthetic score for folder tests\n%%EOF\n"
    BOUNDARY = "synthetic-folder-boundary"

    def setUp(self) -> None:
        super().setUp()
        for target, kwargs in (
            ("pdf_page_count", {"return_value": 1}),
            ("start_song_processing", {}),
        ):
            patcher = mock.patch.object(server, target, **kwargs)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.song_id = hashlib.sha256(self.PDF).hexdigest()[:16]

    def import_pdf(
        self, folder_id: str | None | bool = False, *, pdf: bytes | None = None, instrument: str | None = None,
        youtube_url: str | None = None,
    ) -> tuple[int, Any]:
        fields = {"title": "合成樂譜", "pageStart": "1", "pageEnd": "1"}
        if folder_id is not False:
            fields["folderId"] = folder_id or ""
        if instrument is not None:
            fields["instrument"] = instrument
        if youtube_url is not None:
            fields["youtubeUrl"] = youtube_url
        parts = []
        for name, value in fields.items():
            parts.append(
                f'--{self.BOUNDARY}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode("utf-8")
            )
        parts.append(
            f'--{self.BOUNDARY}\r\nContent-Disposition: form-data; name="part"; filename="synthetic.pdf"\r\n'
            f"Content-Type: application/pdf\r\n\r\n".encode("utf-8") + (pdf or self.PDF) + b"\r\n"
        )
        parts.append(f"--{self.BOUNDARY}--\r\n".encode("utf-8"))
        return self.request(
            "POST", "/api/import", raw=b"".join(parts),
            headers={"Content-Type": f"multipart/form-data; boundary={self.BOUNDARY}"},
        )


class ImportFolderTests(ImportTestCase):
    def delete_imported_song(self) -> None:
        status, _ = self.post(f"/api/songs/{self.song_id}/delete", {})
        self.assertEqual(status, 200)

    def test_an_unknown_folder_id_is_a_400_and_nothing_is_imported(self) -> None:
        before = sorted(path.name for path in self.library.iterdir())
        status, payload = self.import_pdf("ffffffffffffffff")
        self.assertEqual(status, 400)
        self.assertIn("error", payload)
        self.assertEqual(sorted(path.name for path in self.library.iterdir()), before)
        self.assertFalse((self.library / self.song_id).exists())
        server.start_song_processing.assert_not_called()

    def test_a_new_song_lands_in_the_given_folder(self) -> None:
        folder = self.create("合奏 A")
        status, payload = self.import_pdf(folder)
        self.assertEqual(status, 202, payload)
        self.assertEqual(payload["song"]["id"], self.song_id)
        self.assertEqual(self.stored()["assignments"], {self.song_id: folder})
        self.assertEqual(self.songs_payload()["folders"]["assignments"][self.song_id], folder)
        server.start_song_processing.assert_called_once()

    def test_a_new_song_without_a_folder_is_unfiled_and_no_file_is_created(self) -> None:
        status, _ = self.import_pdf()
        self.assertEqual(status, 202)
        self.assertFalse(self.folders_path.exists())
        self.assertNotIn(self.song_id, self.songs_payload()["folders"]["assignments"])

    def test_an_empty_folder_id_field_counts_as_not_sent(self) -> None:
        status, _ = self.import_pdf(None)
        self.assertEqual(status, 202)
        self.assertNotIn(self.song_id, self.songs_payload()["folders"]["assignments"])

    def test_a_new_song_always_resets_a_leftover_assignment(self) -> None:
        folder = self.create("合奏 A")
        other = self.create("獨奏")
        # A leftover for this id: the song directory is gone but the file still names it.
        self.write_folders_file({
            "schemaVersion": 1, "folders": self.stored()["folders"], "assignments": {self.song_id: folder},
        })
        status, _ = self.import_pdf()
        self.assertEqual(status, 202)
        self.assertNotIn(self.song_id, self.songs_payload()["folders"]["assignments"])
        self.assertNotIn(self.song_id, self.stored()["assignments"])
        # And with a folder given, the given one wins over the leftover.
        self.delete_imported_song()
        self.write_folders_file({
            "schemaVersion": 1, "folders": self.stored()["folders"], "assignments": {self.song_id: folder},
        })
        status, _ = self.import_pdf(other)
        self.assertEqual(status, 202)
        self.assertEqual(self.stored()["assignments"], {self.song_id: other})

    def test_a_song_whose_cleanup_failed_at_delete_does_not_come_back_into_its_old_folder(self) -> None:
        folder = self.create("合奏 A")
        self.assertEqual(self.import_pdf(folder)[0], 202)
        with mock.patch.object(server, "clear_song_folder", side_effect=OSError("disk full")):
            self.delete_imported_song()
        self.assertEqual(self.stored()["assignments"], {self.song_id: folder})  # cleanup really was skipped
        self.assertEqual(self.songs_payload()["folders"]["assignments"], {})
        status, _ = self.import_pdf()  # same PDF, same id, no folder
        self.assertEqual(status, 202)
        self.assertEqual(self.songs_payload()["folders"]["assignments"], {})
        self.assertEqual(self.stored()["assignments"], {})

    def test_reimporting_right_after_a_delete_works_while_a_leftover_remains(self) -> None:
        folder = self.create("合奏 A")
        self.assertEqual(self.import_pdf(folder)[0], 202)
        with mock.patch.object(server.shutil, "rmtree", stuck_rmtree):
            self.delete_imported_song()
        leftovers = [path for path in self.library.iterdir() if path.name.startswith(".deleting-")]
        self.assertEqual(len(leftovers), 1)
        self.assertNotIn(self.song_id, [song["id"] for song in self.songs_payload()["songs"]])

        status, payload = self.import_pdf()
        self.assertEqual(status, 202, payload)
        self.assertFalse(payload["existing"])
        self.assertTrue((self.library / self.song_id / "manifest.json").is_file())
        self.assertTrue((self.library / self.song_id / "clarinet3-original.pdf").is_file())
        self.assertIn(self.song_id, [song["id"] for song in self.songs_payload()["songs"]])
        self.assertEqual(self.songs_payload()["folders"]["assignments"], {})

    def test_reimporting_the_same_pdf_keeps_the_folder_unless_one_is_sent(self) -> None:
        first, second = self.create("合奏 A"), self.create("獨奏")
        self.assertEqual(self.import_pdf(first)[0], 202)
        # Make the song a finished one so a second import takes the "existing" path.
        manifest_path = self.library / self.song_id / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest.update(status="confirmed", musicXml="clarinet3.musicxml")
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

        status, payload = self.import_pdf()
        self.assertEqual(status, 200)
        self.assertTrue(payload["existing"])
        self.assertEqual(self.stored()["assignments"], {self.song_id: first})

        status, _ = self.import_pdf(second)
        self.assertEqual(status, 200)
        self.assertEqual(self.stored()["assignments"], {self.song_id: second})

        status, _ = self.import_pdf("ffffffffffffffff")
        self.assertEqual(status, 400)
        self.assertEqual(self.stored()["assignments"], {self.song_id: second})

    def test_reimporting_a_failed_song_into_another_folder_moves_it(self) -> None:
        first, second = self.create("合奏 A"), self.create("獨奏")
        self.assertEqual(self.import_pdf(first)[0], 202)
        manifest_path = self.library / self.song_id / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest.update(status="error", musicXml=None)
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        status, payload = self.import_pdf(second)
        self.assertEqual(status, 202, payload)
        self.assertEqual(self.stored()["assignments"], {self.song_id: second})

    def test_a_broken_folders_file_does_not_block_an_import_without_a_folder(self) -> None:
        self.folders_path.write_bytes(b"{ broken")
        status, _ = self.import_pdf()
        self.assertEqual(status, 202)
        self.assertEqual(self.folders_path.read_bytes(), b"{ broken")
        status, payload = self.import_pdf("0123456789abcdef", pdf=self.PDF + b"another")
        self.assertEqual(status, 400)  # no such folder while the file is unreadable

    # -- instruments ---------------------------------------------------------
    def stored_manifest(self) -> dict[str, Any]:
        return json.loads((self.library / self.song_id / "manifest.json").read_text(encoding="utf-8"))

    def test_a_new_song_is_stored_for_the_instrument_it_was_imported_for(self) -> None:
        status, payload = self.import_pdf(instrument="cello")
        self.assertEqual(status, 202, payload)
        self.assertEqual(payload["song"]["instrument"], "cello")
        self.assertEqual(self.stored_manifest()["instrument"], "cello")

    def test_an_import_without_an_instrument_is_a_clarinet3_song(self) -> None:
        status, payload = self.import_pdf()
        self.assertEqual(status, 202, payload)
        self.assertEqual(self.stored_manifest()["instrument"], "clarinet3")

    def test_an_unknown_instrument_is_a_400_and_nothing_is_imported(self) -> None:
        status, payload = self.import_pdf(instrument="kazoo")
        self.assertEqual(status, 400)
        self.assertIn("聲部", payload["error"])
        self.assertFalse((self.library / self.song_id).exists())
        server.start_song_processing.assert_not_called()

    def test_the_same_pages_cannot_become_a_song_of_another_instrument(self) -> None:
        self.assertEqual(self.import_pdf(instrument="cello")[0], 202)
        before = self.manifest_hashes()
        status, payload = self.import_pdf()  # the same PDF, as Clarinet 3
        self.assertEqual(status, 400)
        self.assertIn("「大提琴」曲庫", payload["error"])
        self.assertIn("Clarinet 3", payload["error"])
        self.assertEqual(self.manifest_hashes(), before)
        server.start_song_processing.assert_called_once()
        # The same instrument still finds its song.
        manifest = self.stored_manifest()
        manifest.update(status="confirmed", musicXml="clarinet3.musicxml")
        (self.library / self.song_id / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        status, payload = self.import_pdf(instrument="cello")
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["existing"])

    def test_an_import_only_goes_into_a_folder_of_its_own_instrument(self) -> None:
        clarinet_folder = self.create("合奏 A")
        status, payload = self.import_pdf(clarinet_folder, instrument="cello")
        self.assertEqual(status, 400)
        self.assertIn("大提琴", payload["error"])
        self.assertFalse((self.library / self.song_id).exists())
        status, payload = self.post("/api/folders/create", {"name": "弦樂", "instrument": "cello"})
        self.assertEqual(status, 200, payload)
        cello_folder = payload["folders"][-1]["id"]
        status, payload = self.import_pdf(cello_folder, instrument="cello")
        self.assertEqual(status, 202, payload)
        self.assertEqual(self.stored()["assignments"], {self.song_id: cello_folder})


class ImportSanitizationTests(ImportTestCase):
    def raw_request_with_connection(
        self, path: str, body: bytes, headers: dict[str, str],
    ) -> tuple[int, dict[str, Any], str]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            conn.request("POST", path, body, headers)
            response = conn.getresponse()
            payload = json.loads(response.read().decode("utf-8"))
            connection_hdr = (response.getheader("Connection") or "").lower()
            return response.status, payload, connection_hdr
        finally:
            conn.close()

    def test_non_multipart_import_returns_fixed_chinese_error_and_logs_server_side(self) -> None:
        cases = (
            ("json", b"{}", {"Content-Type": "application/json"}),
            ("text", b"hello", {"Content-Type": "text/plain"}),
            ("missing content-type", b"hello", {}),
            ("missing boundary", b"--x--\r\n", {"Content-Type": "multipart/form-data"}),
        )
        with mock.patch.object(server.PracticeHandler, "log_error") as log_error:
            for label, body, headers in cases:
                with self.subTest(case=label):
                    status, payload, conn_hdr = self.raw_request_with_connection("/api/import", body, headers)
                    self.assertEqual(status, 400)
                    self.assertEqual(conn_hdr, "close")
                    self.assertRegex(payload["error"], r"[一-鿿]")
                    self.assertNotIn("write()", payload["error"])
                    self.assertNotIn("bytes", payload["error"])
                    self.assertNotIn("Traceback", payload["error"])
        self.assertEqual(log_error.call_count, len(cases))

    def test_multipart_missing_or_non_file_part_and_binary_title_do_not_leak_errors(self) -> None:
        boundary = self.BOUNDARY
        ct = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
        no_part = f"--{boundary}\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nhello\r\n--{boundary}--\r\n".encode()
        text_part = f"--{boundary}\r\nContent-Disposition: form-data; name=\"part\"\r\n\r\n%PDF-fake\r\n--{boundary}--\r\n".encode()
        for label, raw in (("no part", no_part), ("part without filename", text_part)):
            with self.subTest(case=label):
                status, payload, _ = self.raw_request_with_connection("/api/import", raw, ct)
                self.assertEqual(status, 400)
                self.assertRegex(payload["error"], r"[一-鿿]")
                self.assertNotIn("write()", payload["error"])
                self.assertNotIn("TypeError", payload["error"])

        # Binary title field should not crash safe_title with TypeError/bytes error.
        bin_title = (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"title\"; filename=\"t.bin\"\r\n"
            f"Content-Type: application/octet-stream\r\n\r\n".encode()
            + b"\xff\xfe\x00abc\r\n"
            + f"--{boundary}\r\nContent-Disposition: form-data; name=\"pageStart\"\r\n\r\n1\r\n".encode()
            + f"--{boundary}\r\nContent-Disposition: form-data; name=\"pageEnd\"\r\n\r\n1\r\n".encode()
            + f"--{boundary}\r\nContent-Disposition: form-data; name=\"part\"; filename=\"synthetic.pdf\"\r\n"
            f"Content-Type: application/pdf\r\n\r\n".encode()
            + self.PDF
            + f"\r\n--{boundary}--\r\n".encode()
        )
        status, payload, _ = self.raw_request_with_connection("/api/import", bin_title, ct)
        self.assertEqual(status, 202, payload)

    def test_import_masks_runtime_error_and_malformed_youtube_url(self) -> None:
        with mock.patch.object(server, "pdf_page_count", side_effect=RuntimeError("cannot open PDF")), \
             mock.patch.object(server.PracticeHandler, "log_error") as log_error:
            status, payload = self.import_pdf()
        self.assertEqual(status, 400)
        self.assertRegex(payload["error"], r"[一-鿿]")
        self.assertNotIn("cannot open PDF", payload["error"])
        log_error.assert_called()

        status, payload = self.import_pdf(youtube_url="http://[::1")
        self.assertEqual(status, 400)
        self.assertRegex(payload["error"], r"[一-鿿]")
        self.assertNotIn("Invalid IPv6", payload["error"])

    def test_background_import_sanitizes_non_multipart_and_internal_errors(self) -> None:
        with mock.patch.object(server.PracticeHandler, "log_error") as log_error:
            status, payload, conn_hdr = self.raw_request_with_connection(
                f"/api/songs/{SONG_A}/import-background", b"{}", {"Content-Type": "application/json"},
            )
        self.assertEqual(status, 400)
        self.assertEqual(conn_hdr, "close")
        self.assertRegex(payload["error"], r"[一-鿿]")
        self.assertNotIn("write()", payload["error"])
        self.assertNotIn("bytes", payload["error"])
        log_error.assert_called()


class InstrumentFolderTests(FoldersTestCase):
    """Each instrument has its own folders; a folder stored without an instrument is a Clarinet 3 folder."""

    def make_cello_song(self, song_id: str) -> None:
        self.make_song(song_id)
        path = self.library / song_id / "manifest.json"
        manifest = json.loads(path.read_text(encoding="utf-8"))
        manifest["instrument"] = "cello"
        path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")

    def create_for(self, name: str, instrument: str) -> str:
        status, payload = self.post("/api/folders/create", {"name": name, "instrument": instrument})
        self.assertEqual(status, 200, payload)
        return payload["folders"][-1]["id"]

    def test_a_folder_belongs_to_the_instrument_it_was_created_for(self) -> None:
        clarinet = self.create("合奏 A")
        cello = self.create_for("合奏 A", "cello")  # the same name is free for another instrument
        by_id = {folder["id"]: folder for folder in self.songs_payload()["folders"]["folders"]}
        self.assertEqual(by_id[clarinet]["instrument"], "clarinet3")
        self.assertEqual(by_id[cello]["instrument"], "cello")
        status, payload = self.post("/api/folders/create", {"name": "合奏 a", "instrument": "cello"})
        self.assertEqual(status, 400)
        self.assertIn("同名", payload["error"])
        # A rename checks names within the folder's own instrument.
        other = self.create("獨奏")
        status, _ = self.post(f"/api/folders/{other}/rename", {"name": "合奏 A"})
        self.assertEqual(status, 400)
        status, _ = self.post(f"/api/folders/{cello}/rename", {"name": "獨奏"})
        self.assertEqual(status, 200)

    def test_an_unknown_instrument_is_refused(self) -> None:
        status, payload = self.post("/api/folders/create", {"name": "合奏 A", "instrument": "kazoo"})
        self.assertEqual(status, 400)
        self.assertIn("聲部", payload["error"])
        self.assertFalse(self.folders_path.exists())

    def test_a_stored_folder_without_a_known_instrument_is_a_clarinet3_folder(self) -> None:
        self.write_folders_file({"schemaVersion": 1, "folders": [
            {"id": "0123456789abcdef", "name": "舊資料夾", "createdAt": "2026-01-01T00:00:00+00:00"},
            {"id": "0123456789abcde0", "name": "怪資料夾", "createdAt": "2026-01-01T00:00:00+00:00",
             "instrument": "kazoo"},
        ], "assignments": {}})
        before = self.folders_path.read_bytes()
        folders = self.songs_payload()["folders"]["folders"]
        self.assertEqual([folder["instrument"] for folder in folders], ["clarinet3", "clarinet3"])
        self.assertEqual(self.folders_path.read_bytes(), before)  # reading never rewrites the file

    def test_a_song_only_goes_into_a_folder_of_its_own_instrument(self) -> None:
        self.make_cello_song(SONG_B)
        clarinet = self.create("合奏 A")
        cello = self.create_for("弦樂", "cello")
        status, payload = self.post(f"/api/songs/{SONG_B}/folder", {"folderId": clarinet})
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"], "「合奏 A」是 Clarinet 3 的資料夾，不能放大提琴的曲目")
        status, payload = self.post(f"/api/songs/{SONG_A}/folder", {"folderId": cello})
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"], "「弦樂」是大提琴的資料夾，不能放 Clarinet 3 的曲目")
        self.assertFalse(self.stored()["assignments"])
        self.assertEqual(self.post(f"/api/songs/{SONG_B}/folder", {"folderId": cello})[0], 200)
        self.assertEqual(self.post(f"/api/songs/{SONG_A}/folder", {"folderId": clarinet})[0], 200)
        self.assertEqual(self.stored()["assignments"], {SONG_B: cello, SONG_A: clarinet})

    def test_a_song_whose_manifest_cannot_be_read_is_not_moved_as_a_clarinet3_song(self) -> None:
        self.make_cello_song(SONG_B)
        cello, clarinet = self.create_for("弦樂", "cello"), self.create("合奏 A")
        before = self.folders_path.read_bytes()
        for error in (PermissionError("in use"), json.JSONDecodeError("cut off", "", 0)):
            for folder in (cello, clarinet):
                with self.subTest(error=error, folder=folder), mock.patch.object(server, "load_manifest", side_effect=error):
                    status, payload = self.post(f"/api/songs/{SONG_B}/folder", {"folderId": folder})
                self.assertEqual((status, payload["error"]), (400, "讀不到這首歌的資料，請稍後再試"))
        self.assertEqual(self.folders_path.read_bytes(), before)

    def test_moving_a_song_never_has_its_manifest_open_while_another_request_writes_it(self) -> None:
        folder = self.create("合奏 A")
        answers: list[int] = []
        move = threading.Thread(target=lambda: answers.append(
            self.post(f"/api/songs/{SONG_A}/folder", {"folderId": folder})[0]
        ))
        with server.MANIFEST_LOCK:  # as a save or a delete of the song holds it
            with mock.patch.object(server, "load_manifest", side_effect=AssertionError("read during the write")):
                move.start()
                move.join(.5)
                self.assertTrue(move.is_alive(), "the move waits for the write")
                # Waiting must not hold up the other folders.
                self.assertTrue(server.FOLDERS_LOCK.acquire(timeout=1))
                server.FOLDERS_LOCK.release()
        move.join(5)
        self.assertEqual(answers, [200])

    def test_reorder_moves_one_instruments_folders_and_leaves_the_others_where_they_are(self) -> None:
        first, cello_one, second, cello_two = (
            self.create("合奏 A"), self.create_for("弦樂 1", "cello"),
            self.create("合奏 B"), self.create_for("弦樂 2", "cello"),
        )
        status, payload = self.post("/api/folders/reorder", {"ids": [cello_two, cello_one], "instrument": "cello"})
        self.assertEqual(status, 200, payload)
        self.assertEqual([f["id"] for f in self.stored()["folders"]], [first, cello_two, second, cello_one])
        # Without an instrument the ids are the Clarinet 3 folders, as before instruments.
        status, _ = self.post("/api/folders/reorder", {"ids": [second, first]})
        self.assertEqual(status, 200)
        self.assertEqual([f["id"] for f in self.stored()["folders"]], [second, cello_two, first, cello_one])
        # A list with another instrument's folder in it is refused and changes nothing.
        status, _ = self.post("/api/folders/reorder", {"ids": [second, first, cello_one]})
        self.assertEqual(status, 400)
        self.assertEqual([f["id"] for f in self.stored()["folders"]], [second, cello_two, first, cello_one])


if __name__ == "__main__":
    unittest.main()
