#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import os
import json
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import test_folders

START_SONG_PROCESSING = test_folders.server.start_song_processing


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


class SafeSaveTests(unittest.TestCase):
    """A power cut during a save leaves the old file or the new one, never an empty one."""

    def order_of_saving(self, save: object) -> list[str]:
        order: list[str] = []
        real_sync, real_replace = os.fsync, Path.replace

        def sync(descriptor: int) -> None:
            order.append(f"on disk: {os.fstat(descriptor).st_size > 0}")
            real_sync(descriptor)

        def replace(source: Path, target: Path) -> Path:
            order.append("renamed")
            return real_replace(source, target)

        with mock.patch.object(server.os, "fsync", side_effect=sync), \
             mock.patch.object(Path, "replace", autospec=True, side_effect=replace):
            save()
        return order

    def test_json_is_on_disk_before_it_takes_the_old_files_place(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "manifest.json"
            order = self.order_of_saving(lambda: server.atomic_json(path, {"title": "synthetic"}))
            self.assertEqual(order, ["on disk: True", "renamed"])
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {"title": "synthetic"})

    def test_an_uploaded_score_is_on_disk_before_it_takes_the_old_files_place(self) -> None:
        score = (b'<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Flute</part-name>'
                 b'</score-part></part-list><part id="P1"/></score-partwise>')
        with tempfile.TemporaryDirectory() as directory:
            order = self.order_of_saving(
                lambda: server.store_background_musicxml(Path(directory), score, "clarinet3"))
            self.assertEqual(order, ["on disk: True", "renamed"])
            self.assertEqual((Path(directory) / "total-score.musicxml").read_bytes(), score)


class RecognitionActionTests(test_folders.ImportTestCase):
    """Cancelling and retrying never leave a song waiting for a job that does not exist."""

    def setUp(self) -> None:
        super().setUp()
        self.app = test_folders.server
        self.song = test_folders.SONG_A
        self.release = threading.Event()
        self.addCleanup(self.release.set)
        # ImportTestCase only records the start of a recognition; here it really starts.
        starter = mock.patch.object(self.app, "start_song_processing", START_SONG_PROCESSING)
        starter.start()
        self.addCleanup(starter.stop)

    def set_manifest(self, song_id: str, **updates: object) -> bytes:
        path = self.library / song_id / "manifest.json"
        manifest = {**json.loads(path.read_text(encoding="utf-8")), **updates}
        path.write_text(json.dumps(manifest), encoding="utf-8")
        return path.read_bytes()

    def status_of(self, song_id: str) -> str:
        return json.loads(test_folders.read_while_replaced(self.library / song_id / "manifest.json"))["status"]

    def earlier_job(self, song_id: str) -> None:
        """A job that has already written its last status but has not left the job list yet."""
        job = self.app.ProcessingJob(song_id)

        def finish() -> None:
            self.release.wait(10)
            with self.app.PROCESSING_JOBS_LOCK:
                self.app.PROCESSING_JOBS.pop(song_id, None)

        job.thread = threading.Thread(target=finish, daemon=True)
        self.app.PROCESSING_JOBS[song_id] = job
        self.addCleanup(self.app.PROCESSING_JOBS.pop, song_id, None)
        self.addCleanup(job.thread.join, 10)
        self.addCleanup(self.release.set)
        job.thread.start()

    def recognize_at_once(self) -> mock.Mock:
        def finish(project: Path, job: object = None) -> None:
            self.app.save_manifest(project, status="review", musicXml="clarinet3.musicxml")

        patcher = mock.patch.object(self.app, "process_song", side_effect=finish)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def wait_for(self, song_id: str, status: str) -> None:
        deadline = time.monotonic() + 5
        while self.status_of(song_id) != status and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertEqual(self.status_of(song_id), status)

    def test_a_retry_waits_for_the_job_that_is_just_ending(self) -> None:
        self.set_manifest(self.song, status="cancelled", musicXml=None)
        self.recognize_at_once()
        self.earlier_job(self.song)
        threading.Timer(.2, self.release.set).start()
        status, payload = self.post(f"/api/songs/{self.song}/retry-song")
        self.assertEqual(status, 202, payload)
        self.wait_for(self.song, "review")

    def test_a_song_that_is_already_recognized_is_not_recognized_again(self) -> None:
        # Its MusicXML may have been corrected by hand, and a new recognition writes over it.
        recognize = self.recognize_at_once()
        for song_status in ("review", "confirmed"):
            with self.subTest(status=song_status):
                before = self.set_manifest(self.song, status=song_status, musicXml="clarinet3.musicxml")
                status, payload = self.post(f"/api/songs/{self.song}/retry-song")
                self.assertEqual(status, 409, payload)
                self.assertIn("已經辨識完成", payload["error"])
                self.assertEqual((self.library / self.song / "manifest.json").read_bytes(), before)
        recognize.assert_not_called()

    def test_a_retry_that_cannot_start_leaves_the_song_as_it_was(self) -> None:
        before = self.set_manifest(self.song, status="cancelled", musicXml=None)
        self.earlier_job(self.song)
        with mock.patch.object(self.app, "JOB_STOP_WAIT_SECONDS", .1, create=True):
            status, payload = self.post(f"/api/songs/{self.song}/retry-song")
        self.assertEqual(status, 409, payload)
        self.assertEqual((self.library / self.song / "manifest.json").read_bytes(), before)

    def test_importing_a_failed_song_again_waits_for_the_job_that_is_just_ending(self) -> None:
        self.recognize_at_once()
        self.assertEqual(self.import_pdf()[0], 202)
        self.wait_for(self.song_id, "review")
        self.set_manifest(self.song_id, status="error", musicXml=None)
        self.earlier_job(self.song_id)
        threading.Timer(.2, self.release.set).start()
        status, payload = self.import_pdf()
        self.assertEqual(status, 202, payload)
        self.wait_for(self.song_id, "review")

    def post_in_background(self, action: str) -> tuple[threading.Thread, list[int]]:
        answers: list[int] = []
        thread = threading.Thread(target=lambda: answers.append(self.post(f"/api/songs/{self.song}/{action}")[0]))
        self.addCleanup(thread.join, 10)
        self.addCleanup(self.release.set)
        thread.start()
        return thread, answers

    def hold_once(self, name: str) -> threading.Event:
        """Make the first call of a server function wait for `release`; the event says that it has got there."""
        reached, real = threading.Event(), getattr(self.app, name)

        def held(*args: object, **kwargs: object) -> object:
            if not reached.is_set():
                reached.set()
                self.release.wait(10)
            return real(*args, **kwargs)

        patcher = mock.patch.object(self.app, name, side_effect=held)
        patcher.start()
        self.addCleanup(patcher.stop)
        return reached

    def test_of_two_retries_only_one_recognizes_the_song(self) -> None:
        self.set_manifest(self.song, status="cancelled", musicXml=None)
        recognize = self.recognize_at_once()
        reached = self.hold_once("queue_song_processing")
        first, answers = self.post_in_background("retry-song")
        self.assertTrue(reached.wait(5))
        self.assertEqual(self.post(f"/api/songs/{self.song}/retry-song")[0], 202)
        self.wait_for(self.song, "review")
        self.release.set()
        first.join(10)
        self.assertEqual(answers, [409])
        self.assertEqual(recognize.call_count, 1)

    def test_a_cancel_while_the_job_is_being_started_cancels_it(self) -> None:
        self.set_manifest(self.song, status="error", musicXml=None)

        def recognize(project: Path, job: object) -> None:
            stopped = job.cancelled.wait(1)
            self.app.save_manifest(project, status="cancelled" if stopped else "review")

        with mock.patch.object(self.app, "process_song", side_effect=recognize):
            reached = self.hold_once("start_song_processing")
            retry, _ = self.post_in_background("retry-song")
            self.assertTrue(reached.wait(5))
            cancel, answers = self.post_in_background("cancel")
            time.sleep(.2)
            self.release.set()
            retry.join(10)
            cancel.join(10)
            self.wait_for(self.song, "cancelled")
        self.assertEqual(answers, [200])

    def test_a_retry_of_a_song_that_was_deleted_meanwhile_is_answered(self) -> None:
        self.set_manifest(self.song, status="error", musicXml=None)
        reached = self.hold_once("queue_song_processing")
        retry, answers = self.post_in_background("retry-song")
        self.assertTrue(reached.wait(5))
        self.assertEqual(self.post(f"/api/songs/{self.song}/delete")[0], 200)
        self.release.set()
        retry.join(10)
        self.assertEqual(answers, [404])

    def test_cancelling_a_song_whose_job_is_gone_ends_the_waiting(self) -> None:
        self.set_manifest(self.song, status="queued", musicXml=None)
        status, payload = self.post(f"/api/songs/{self.song}/cancel")
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["status"], "cancelled")
        self.assertEqual(self.status_of(self.song), "cancelled")


if __name__ == "__main__":
    unittest.main()
