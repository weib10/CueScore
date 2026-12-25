#!/usr/bin/env python3
"""A stored file that cannot be read is never taken for an empty one.

Three cases look alike to a careless reader and must not be confused: there is no file (nothing is stored
yet), the file is damaged, and the file is fine but another program holds it right now.  Song titles and
videos are synthetic.
"""

from __future__ import annotations

import contextlib
import ctypes
import json
import os
import threading
import time
import unittest
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from unittest import mock

import test_folders
from test_folders import SONG_A, SONG_B, SONG_LEGACY

server = test_folders.server


@contextlib.contextmanager
def held_by_another_program(path: Path) -> Iterator[None]:
    """Keep `path` open so that nobody else can read it, as a backup or antivirus program may.

    Renaming it still works. That is the dangerous case: code that takes the failed read for a damaged or
    missing file can move the good one out of the way and write a new one.
    """
    if os.name != "nt":
        mode = path.stat().st_mode
        path.chmod(0)
        try:
            yield
        finally:
            path.chmod(mode)
        return
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.restype = ctypes.c_void_p
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    generic_read, share_delete, open_existing = 0x80000000, 4, 3
    handle = kernel32.CreateFileW(str(path), generic_read, share_delete, None, open_existing, 0, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        kernel32.CloseHandle(handle)


class DamagedManifestTests(test_folders.FoldersTestCase):
    """One song's manifest.json never decides whether the other songs can be played."""

    TITLE = "練習曲"
    TEXT = json.dumps({"id": SONG_A, "title": TITLE, "status": "review", "pageUrls": []}, ensure_ascii=False)
    # (what happened to the file, its bytes, whether the title can still be made out)
    DAMAGED: tuple[tuple[str, bytes, bool], ...] = (
        ("saved in the PC's old Chinese encoding", TEXT.encode("cp950"), True),
        ("cut off", TEXT.encode("utf-8")[:-20], True),
        ("empty", b"", False),
        ("zeros after a power cut", b"\0" * 4096, False),
        ("a list", b"[]", False),
        ("null", b"null", False),
        ("not text at all", b"\xff\xfe\x00bad", False),
    )

    def setUp(self) -> None:
        super().setUp()
        self.manifest = self.library / SONG_A / "manifest.json"

    def listed(self, payload: dict[str, Any]) -> set[str]:
        return {song["id"] for song in payload["songs"]}

    def test_the_other_songs_are_listed_and_the_damaged_one_is_named(self) -> None:
        for label, content, title_known in self.DAMAGED:
            with self.subTest(file=label):
                self.manifest.write_bytes(content)
                payload = self.songs_payload()
                self.assertEqual(self.listed(payload), {SONG_B, SONG_LEGACY})
                self.assertIn(SONG_A, payload["songsError"])
                self.assertIn("損壞", payload["songsError"])
                self.assertIn("沒有被刪除", payload["songsError"])
                self.assertEqual(self.TITLE in payload["songsError"], title_known, payload["songsError"])
                self.assertEqual(self.manifest.read_bytes(), content, "listing the songs changed the file")

    def test_a_library_without_damage_reports_none(self) -> None:
        payload = self.songs_payload()
        self.assertEqual(self.listed(payload), {SONG_A, SONG_B, SONG_LEGACY})
        self.assertNotIn("songsError", payload)

    def test_a_manifest_held_by_another_program_is_not_called_damaged(self) -> None:
        with held_by_another_program(self.manifest):
            payload = self.songs_payload()
        self.assertEqual(self.listed(payload), {SONG_B, SONG_LEGACY})
        self.assertIn(SONG_A, payload["songsError"])
        self.assertIn("暫時讀不到", payload["songsError"])
        self.assertNotIn("損壞", payload["songsError"])
        self.assertEqual(self.listed(self.songs_payload()), {SONG_A, SONG_B, SONG_LEGACY})

    def test_songs_held_by_another_program_keep_nobody_waiting(self) -> None:
        # A listing has the lock that every save needs, so it tries each song once.
        with contextlib.ExitStack() as holds:
            for song_id in (SONG_A, SONG_B, SONG_LEGACY):
                holds.enter_context(held_by_another_program(self.library / song_id / "manifest.json"))
            began = time.monotonic()
            payload = self.songs_payload()
            took = time.monotonic() - began
        self.assertEqual(payload["songs"], [])
        self.assertIn("有 3 首", payload["songsError"])
        self.assertLess(took, .5)

    def test_a_song_deleted_during_the_listing_is_not_reported(self) -> None:
        paths = [*server.song_manifest_paths(), self.library / "cccccccccccccccc" / "manifest.json"]
        with mock.patch.object(server, "song_manifest_paths", return_value=paths):
            payload = self.songs_payload()
        self.assertEqual(self.listed(payload), {SONG_A, SONG_B, SONG_LEGACY})
        self.assertNotIn("songsError", payload)

    def test_a_manifest_saved_with_a_byte_order_mark_is_an_ordinary_song(self) -> None:
        self.manifest.write_bytes(self.TEXT.encode("utf-8-sig"))
        payload = self.songs_payload()
        self.assertNotIn("songsError", payload)
        self.assertIn(self.TITLE, [song["title"] for song in payload["songs"]])

    def test_the_server_starts_and_recovers_the_other_songs(self) -> None:
        interrupted = self.library / SONG_B / "manifest.json"
        fake_server = mock.Mock()
        fake_server.serve_forever.side_effect = KeyboardInterrupt
        for label, content, _ in self.DAMAGED:
            with self.subTest(file=label):
                self.manifest.write_bytes(content)
                stored = {**json.loads(interrupted.read_text(encoding="utf-8")), "status": "recognizing"}
                interrupted.write_text(json.dumps(stored), encoding="utf-8")
                with mock.patch.object(server, "ThreadingHTTPServer", return_value=fake_server):
                    server.main()
                self.assertEqual(json.loads(interrupted.read_text(encoding="utf-8"))["status"], "error")
                self.assertEqual(self.manifest.read_bytes(), content)

    def test_every_action_on_the_damaged_song_is_answered_and_changes_nothing(self) -> None:
        for label, content, _ in self.DAMAGED:
            self.manifest.write_bytes(content)
            for action, body in (
                ("practice", {"practiceStatus": "practicing"}), ("cancel", {}), ("retry-song", {}),
                ("select-part", {"partId": "P1"}), ("report", {"measures": [5]}),
            ):
                with self.subTest(file=label, action=action):
                    status, payload = self.post(f"/api/songs/{SONG_A}/{action}", body)
                    self.assertGreaterEqual(status, 400)
                    self.assertIn("損壞", payload["error"])
                    self.assertEqual(self.manifest.read_bytes(), content)

    def test_an_action_on_a_song_held_by_another_program_asks_to_try_again(self) -> None:
        before = self.manifest.read_bytes()
        with held_by_another_program(self.manifest):
            for action in ("practice", "cancel", "retry-song"):
                with self.subTest(action=action):
                    status, payload = self.post(f"/api/songs/{SONG_A}/{action}", {"practiceStatus": "practicing"})
                    self.assertGreaterEqual(status, 400)
                    self.assertIn("請稍後再試", payload["error"])
        self.assertEqual(self.manifest.read_bytes(), before)


class YouTubeSettingsTests(test_folders.FoldersTestCase):
    """The videos and their pairings survive a read of youtube-library.json that fails."""

    VIDEOS = tuple(f"synthVideo{number}" for number in range(8))
    NEW_VIDEO = "synthVideoX"

    def setUp(self) -> None:
        super().setUp()
        self.youtube = self.root / "youtube-library.json"
        for video_id in self.VIDEOS:
            status, payload = self.bind(video_id)
            self.assertEqual(status, 200, payload)
        self.good = self.youtube.read_bytes()
        self.damaged = (
            ("cut off", self.good[: len(self.good) // 2]),
            ("empty", b""),
            ("zeros after a power cut", b"\0" * 4096),
            ("a list", b"[]"),
            ("videos that are not an object", b'{"schemaVersion": 1, "videos": []}'),
            ("saved in the PC's old Chinese encoding", self.good.decode("utf-8").encode("cp950")),
        )

    def bind(self, video_id: str) -> tuple[int, Any]:
        return self.post("/api/youtube/bind", {"videoId": video_id, "songId": SONG_A, "title": "合成影片"})

    def stored_videos(self) -> set[str]:
        return set(json.loads(self.youtube.read_text(encoding="utf-8"))["videos"])

    def kept_copies(self) -> list[Path]:
        return sorted(self.root.glob("youtube-library.json.broken-*"))

    def assert_untouched(self, content: bytes) -> None:
        self.assertEqual(self.youtube.read_bytes(), content)
        self.assertEqual(self.kept_copies(), [])

    def test_damaged_settings_are_reported_and_left_alone_by_reading(self) -> None:
        for label, content in self.damaged:
            with self.subTest(file=label):
                self.youtube.write_bytes(content)
                payload = self.songs_payload()
                self.assertIsNone(payload["youtubeLibrary"], "an empty library would say there are no videos")
                self.assertIn("損壞", payload["youtubeLibraryError"])
                self.assertEqual(len(payload["songs"]), 3)
                self.assert_untouched(content)

    def test_the_next_change_keeps_the_damaged_file_beside_the_new_one(self) -> None:
        for label, content in self.damaged:
            with self.subTest(file=label):
                self.youtube.write_bytes(content)
                status, payload = self.bind(self.NEW_VIDEO)
                self.assertEqual(status, 200, payload)
                (copy,) = self.kept_copies()
                self.assertEqual(copy.read_bytes(), content)
                self.assertEqual(self.stored_videos(), {self.NEW_VIDEO})
                self.assertNotIn("youtubeLibraryError", self.songs_payload())
                copy.unlink()

    def test_a_refused_change_leaves_the_damaged_file_where_it_is(self) -> None:
        content = self.good[: len(self.good) // 2]
        self.youtube.write_bytes(content)
        for action, body in (
            ("unbind", {"videoId": self.VIDEOS[0]}),
            ("sync-playlist", {"videoIds": [self.NEW_VIDEO]}),
            ("bind", {"videoId": self.NEW_VIDEO, "songId": "no-such-song"}),
        ):
            with self.subTest(action=action):
                status, _ = self.post(f"/api/youtube/{action}", body)
                self.assertGreaterEqual(status, 400)
                self.assert_untouched(content)

    def test_settings_held_by_another_program_are_not_changed(self) -> None:
        with held_by_another_program(self.youtube):
            payload = self.songs_payload()
            self.assertIsNone(payload["youtubeLibrary"])
            self.assertIn("暫時讀不到", payload["youtubeLibraryError"])
            self.assertNotIn("損壞", payload["youtubeLibraryError"])
            status, payload = self.bind(self.NEW_VIDEO)
            self.assertGreaterEqual(status, 400)
            self.assertIn("請稍後再試", payload["error"])
        self.assert_untouched(self.good)
        payload = self.songs_payload()
        self.assertEqual(set(payload["youtubeLibrary"]["videos"]), set(self.VIDEOS))
        self.assertNotIn("youtubeLibraryError", payload)

    def test_settings_held_only_when_they_are_saved_are_not_changed_either(self) -> None:
        library = server.load_youtube_library()
        with held_by_another_program(self.youtube), self.assertRaises(server.StoredFileError):
            server.save_youtube_library(library)
        self.assert_untouched(self.good)

    def test_a_change_waits_out_a_short_hold_and_loses_nothing(self) -> None:
        hold = held_by_another_program(self.youtube)
        hold.__enter__()
        threading.Timer(.08, hold.__exit__, (None, None, None)).start()
        status, payload = self.bind(self.NEW_VIDEO)
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.stored_videos(), {*self.VIDEOS, self.NEW_VIDEO})
        self.assertEqual(self.kept_copies(), [])

    def test_a_segment_with_an_impossible_time_goes_alone(self) -> None:
        # Such a number stopped the whole listing: too large for a float, or not JSON any more in the answer.
        stored = json.loads(self.good)
        stored["videos"][self.VIDEOS[0]]["segments"] = [
            {"id": name, "name": name, "startSeconds": 1, "endSeconds": end,
             "scoreStartOccurrenceId": "play-0001", "scoreEndOccurrenceId": "play-0002"}
            for name, end in (("huge", 10 ** 400), ("endless", float("inf")), ("no number", float("nan")), ("good", 9))
        ]
        self.youtube.write_text(json.dumps(stored), encoding="utf-8")
        library = self.songs_payload()["youtubeLibrary"]
        self.assertEqual(set(library["videos"]), set(self.VIDEOS))
        self.assertEqual([segment["id"] for segment in library["videos"][self.VIDEOS[0]]["segments"]], ["good"])

    def test_a_video_paired_with_a_damaged_song_names_that_song(self) -> None:
        (self.library / SONG_A / "manifest.json").write_bytes('{"title": "練習曲", "stat'.encode("utf-8"))
        status, payload = self.post("/api/youtube/bind", {
            "videoId": self.VIDEOS[0], "songId": SONG_B, "replaceExisting": True,
        })
        self.assertEqual(status, 400)
        self.assertIn("損壞", payload["error"])
        self.assertIn("練習曲", payload["error"])  # not SONG_B, which is fine
        self.assert_untouched(self.good)

    def test_settings_saved_with_a_byte_order_mark_are_read(self) -> None:
        self.youtube.write_bytes(b"\xef\xbb\xbf" + self.good)
        self.assertEqual(set(self.songs_payload()["youtubeLibrary"]["videos"]), set(self.VIDEOS))

    def test_a_song_can_be_deleted_while_the_settings_are_damaged(self) -> None:
        content = self.good[: len(self.good) // 2]
        self.youtube.write_bytes(content)
        status, payload = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual(status, 200, payload)
        self.assertFalse((self.library / SONG_A).exists())
        self.assert_untouched(content)

    def test_a_song_is_not_deleted_while_its_pairings_cannot_be_removed(self) -> None:
        with held_by_another_program(self.youtube):
            status, payload = self.post(f"/api/songs/{SONG_A}/delete", {})
        self.assertEqual((status, payload["error"]), (409, server.SONG_YOUTUBE_SAVE_FAILED_MESSAGE))
        self.assertTrue((self.library / SONG_A / "manifest.json").is_file())
        self.assert_untouched(self.good)


class ImportTests(test_folders.ImportTestCase):
    """Once an import has made its song, nothing about the YouTube settings stops the recognition."""

    LINK = "https://youtu.be/synthVideoX"

    def setUp(self) -> None:
        super().setUp()
        server.configure_youtube_url("https://youtu.be/synthVideo0")
        self.youtube = self.root / "youtube-library.json"
        self.before = self.youtube.read_bytes()

    def assert_imported_without_the_link(self, status: int, payload: dict[str, Any]) -> None:
        self.assertEqual(status, 202, payload)
        self.assertEqual(payload["song"]["id"], self.song_id)
        self.assertIsNone(payload["youtubeLibrary"])
        self.assertRegex(payload["youtubeLibraryError"], "^YouTube 設定檔暫時")
        server.start_song_processing.assert_called_once()
        self.assertEqual(self.youtube.read_bytes(), self.before)

    def test_a_link_that_cannot_be_added_does_not_stop_the_import(self) -> None:
        with held_by_another_program(self.youtube):
            answer = self.import_pdf(youtube_url=self.LINK)
        self.assert_imported_without_the_link(*answer)

    def test_a_link_that_cannot_be_saved_does_not_stop_the_import(self) -> None:
        with mock.patch.object(server, "save_youtube_library", side_effect=PermissionError(13, "in use")):
            answer = self.import_pdf(youtube_url=self.LINK)
        self.assert_imported_without_the_link(*answer)

    def test_no_other_trouble_with_the_link_stops_the_recognition(self) -> None:
        with mock.patch.object(server, "configure_youtube_url", side_effect=RuntimeError("anything at all")):
            self.import_pdf(youtube_url=self.LINK)
        server.start_song_processing.assert_called_once()

    def test_an_import_without_a_link_works_while_the_settings_are_damaged(self) -> None:
        self.youtube.write_bytes(b"{ cut off")
        status, payload = self.import_pdf()
        self.assertEqual(status, 202, payload)
        self.assertIn("損壞", payload["youtubeLibraryError"])
        server.start_song_processing.assert_called_once()
        self.assertEqual(self.youtube.read_bytes(), b"{ cut off")

    def test_a_song_whose_manifest_is_damaged_is_not_recognized_again(self) -> None:
        # Recognizing it again would write over a score that was corrected by hand.
        self.assertEqual(self.import_pdf()[0], 202)
        manifest = self.library / self.song_id / "manifest.json"
        manifest.write_bytes(b"{ cut off")
        server.start_song_processing.reset_mock()
        status, payload = self.import_pdf()
        self.assertEqual(status, 400)
        self.assertIn("這首曲目的資料檔損壞", payload["error"])
        server.start_song_processing.assert_not_called()
        self.assertEqual(manifest.read_bytes(), b"{ cut off")


class FoldersHeldByAnotherProgramTests(test_folders.ImportTestCase):
    """A folders.json that is fine but cannot be read right now is not treated as a damaged one."""

    def setUp(self) -> None:
        super().setUp()
        self.folder = self.create("合奏 A")
        self.post(f"/api/songs/{SONG_B}/folder", {"folderId": self.folder})
        self.before = self.folders_path.read_bytes()

    def assert_untouched(self) -> None:
        self.assertEqual(self.folders_path.read_bytes(), self.before)
        self.assertEqual(list(self.library.glob("folders.json.broken-*")), [])

    def test_the_folders_are_reported_and_a_change_is_refused(self) -> None:
        with held_by_another_program(self.folders_path):
            payload = self.songs_payload()
            status, answer = self.post("/api/folders/create", {"name": "獨奏"})
        self.assertIsNone(payload["folders"], "no folders would say that every song is unfiled")
        self.assertIn("暫時讀不到", payload["foldersError"])
        self.assertNotIn("損壞", payload["foldersError"])
        self.assertGreaterEqual(status, 400)
        self.assertIn("請稍後再試", answer["error"])
        self.assert_untouched()

    def test_a_short_hold_loses_no_folder(self) -> None:
        hold = held_by_another_program(self.folders_path)
        hold.__enter__()
        threading.Timer(.08, hold.__exit__, (None, None, None)).start()
        status, payload = self.post("/api/folders/create", {"name": "獨奏"})
        self.assertEqual((status, self.names(payload)), (200, ["合奏 A", "獨奏"]))
        self.assertEqual(payload["assignments"], {SONG_B: self.folder})
        self.assertEqual(list(self.library.glob("folders.json.broken-*")), [])

    def test_songs_can_still_be_deleted_and_imported(self) -> None:
        with held_by_another_program(self.folders_path):
            deleted, imported = self.post(f"/api/songs/{SONG_A}/delete", {}), self.import_pdf()
        self.assertEqual(deleted, (200, {"ok": True}))
        self.assertEqual(imported[0], 202, imported[1])
        self.assert_untouched()

    def test_an_import_into_a_folder_waits_for_another_try(self) -> None:
        with held_by_another_program(self.folders_path):
            status, payload = self.import_pdf(self.folder)
        self.assertEqual(status, 400)
        self.assertIn("請稍後再試", payload["error"])  # not "there is no such folder"
        self.assertFalse((self.library / self.song_id).exists())
        self.assert_untouched()


class PairingTests(test_folders.FoldersTestCase):
    """A paired device stays paired unless the stored token is really gone."""

    handler_cls = test_folders.AccessTests.LanHandler

    def setUp(self) -> None:
        super().setUp()
        self.token_file = self.root / "access-control.json"
        self.cookie = {"Cookie": server.access_cookie_header().split(";")[0]}
        self.stored = self.token_file.read_bytes()
        self.restart()

    def restart(self) -> None:
        server._ACCESS_TOKEN = None  # what a restarted server knows: nothing until it reads the file

    def songs_status(self) -> tuple[int, Any]:
        return self.request("GET", "/api/songs", headers={**self.cookie, "Host": f"192.168.0.10:{self.port}"})

    def kept_copies(self) -> list[Path]:
        return sorted(self.root.glob("access-control.json.broken-*"))

    def test_a_token_held_by_another_program_is_not_replaced(self) -> None:
        with held_by_another_program(self.token_file):
            status, payload = self.songs_status()
            self.assertEqual(status, 503)
            self.assertIn("請稍後再試", payload["error"])
            status, payload = self.request(
                "POST", "/api/pair", {"code": server.PAIRING_CODE},
                headers={"Host": f"192.168.0.10:{self.port}"},
            )
            self.assertGreaterEqual(status, 400)
            self.assertIn("請稍後再試", payload["error"])
        self.assertEqual(self.token_file.read_bytes(), self.stored)
        self.assertEqual(self.songs_status()[0], 200, "the device is still paired")
        self.assertEqual(self.kept_copies(), [])

    def test_a_short_hold_unpairs_nobody(self) -> None:
        hold = held_by_another_program(self.token_file)
        hold.__enter__()
        threading.Timer(.08, hold.__exit__, (None, None, None)).start()
        self.assertEqual(self.songs_status()[0], 200)
        self.assertEqual(self.token_file.read_bytes(), self.stored)

    def test_a_damaged_token_file_is_kept_beside_the_new_one(self) -> None:
        for label, content in (
            ("cut off", self.stored[:-10]), ("empty", b""), ("a list", b"[]"), ("not text", b"\xff\xfe\x00bad"),
            ("no usable token", b'{"schemaVersion": 1, "token": "short"}'),
        ):
            with self.subTest(file=label):
                self.token_file.write_bytes(content)
                self.restart()
                status, payload = self.songs_status()
                self.assertEqual((status, payload["pairingRequired"]), (401, True))  # the old token is gone
                (copy,) = self.kept_copies()
                self.assertEqual(copy.read_bytes(), content)
                self.assertGreaterEqual(len(json.loads(self.token_file.read_text(encoding="utf-8"))["token"]), 32)
                copy.unlink()

    def test_the_first_start_makes_a_token(self) -> None:
        self.token_file.unlink()
        self.assertEqual(self.songs_status()[0], 401)
        self.assertTrue(self.token_file.is_file())
        self.assertEqual(self.kept_copies(), [])


if __name__ == "__main__":
    unittest.main()
