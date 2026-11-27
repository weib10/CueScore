#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import os
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock


TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-score-jobs-")
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_score_jobs_server_under_test", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


class FakeRunningProcess:
    def __init__(self) -> None:
        self.started = threading.Event()
        self.terminated = False
        self.returncode: int | None = None

    def communicate(self, timeout: float | None = None) -> tuple[str, str]:
        self.started.set()
        if self.returncode is None:
            raise subprocess.TimeoutExpired("audiveris", timeout or 0)
        return "", ""

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = -15

    def poll(self) -> int | None:
        return self.returncode

    def kill(self) -> None:
        self.returncode = -9


class ScoreJobTests(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "POSIX mode bits or privileged symlink creation; Windows runtime tested separately")
    def test_generated_output_accepts_existing_shared_mode(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "synthetic.musicxml"
            output.write_text("synthetic")
            output.chmod(0o664)
            with mock.patch.object(server.os, "chmod", side_effect=PermissionError):
                server.ensure_shared_output_mode(output)
            output.chmod(0o600)
            with mock.patch.object(server.os, "chmod", side_effect=PermissionError):
                with self.assertRaises(PermissionError):
                    server.ensure_shared_output_mode(output)

    def test_shared_library_owned_by_another_user_can_start(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-shared-start-") as directory:
            fake_server = mock.Mock()
            fake_server.serve_forever.side_effect = KeyboardInterrupt
            with mock.patch.object(server, "LIBRARY", Path(directory)), \
                 mock.patch.object(server.os, "chmod", side_effect=PermissionError), \
                 mock.patch.object(server.os, "access", return_value=True), \
                 mock.patch.object(server, "ensure_shared_library_permissions"), \
                 mock.patch.object(server, "recover_interrupted_jobs"), \
                 mock.patch.object(server, "ThreadingHTTPServer", return_value=fake_server), \
                 mock.patch("builtins.print"):
                server.main()
            fake_server.serve_forever.assert_called_once()
            fake_server.server_close.assert_called_once()

    def test_unwritable_shared_library_still_rejects_startup(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-shared-denied-") as directory:
            with mock.patch.object(server, "LIBRARY", Path(directory)), \
                 mock.patch.object(server.os, "chmod", side_effect=PermissionError), \
                 mock.patch.object(server.os, "access", return_value=False), \
                 mock.patch.object(server, "ThreadingHTTPServer") as listener:
                with self.assertRaises(PermissionError):
                    server.main()
            listener.assert_not_called()

    def test_page_range_is_required_and_must_fit_the_uploaded_pdf(self) -> None:
        self.assertEqual(server.parse_page_range("7", "12", 149), (7, 12))
        for first, last in [("", ""), ("0", "1"), ("12", "7"), ("1", "150")]:
            with self.subTest(first=first, last=last), self.assertRaises(ValueError):
                server.parse_page_range(first, last, 149)

    def test_selected_pages_replace_the_full_upload_before_recognition(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-page-range-") as directory:
            project = Path(directory)

            def fake_extract(source: Path, target: Path, first: int, last: int) -> None:
                self.assertTrue(source.read_bytes().startswith(b"%PDF-"))
                self.assertEqual((first, last), (40, 45))
                target.write_bytes(b"%PDF-selected-pages")

            with (
                mock.patch.object(server, "pdf_page_count", return_value=149),
                mock.patch.object(server, "extract_pdf_pages", side_effect=fake_extract),
            ):
                total = server.store_selected_part_pdf(
                    b"%PDF-full-book",
                    project / "clarinet3-original.pdf",
                    "40",
                    "45",
                )

            self.assertEqual(total, 149)
            self.assertEqual((project / "clarinet3-original.pdf").read_bytes(), b"%PDF-selected-pages")
            self.assertFalse(any(project.glob("*.uploading.pdf")))

    def test_managed_omr_process_can_be_cancelled(self) -> None:
        fake_process = FakeRunningProcess()
        job = server.ProcessingJob("song-one")
        captured: list[BaseException] = []

        def invoke() -> None:
            try:
                with mock.patch.object(server.subprocess, "Popen", return_value=fake_process):
                    server.run_managed_process(["audiveris"], job, timeout_seconds=60)
            except BaseException as error:
                captured.append(error)

        worker = threading.Thread(target=invoke)
        worker.start()
        self.assertTrue(fake_process.started.wait(1))
        job.cancel()
        worker.join(2)

        self.assertFalse(worker.is_alive())
        self.assertTrue(fake_process.terminated)
        self.assertEqual(len(captured), 1)
        self.assertIsInstance(captured[0], server.ProcessingCancelled)

    def test_delete_cancels_processing_before_removing_song_directory(self) -> None:
        project = server.LIBRARY / "song-to-delete"
        project.mkdir(parents=True, exist_ok=True)
        (project / "manifest.json").write_text("{}", encoding="utf-8")

        with mock.patch.object(server, "cancel_song_processing", return_value=True) as cancel:
            server.delete_song(project)

        cancel.assert_called_once_with(project, wait_seconds=10)
        self.assertFalse(project.exists())


if __name__ == "__main__":
    unittest.main()
