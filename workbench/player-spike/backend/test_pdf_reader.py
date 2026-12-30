#!/usr/bin/env python3
"""A part whose PDF is drawn is read from the PDF; every other part is recognized from its pictures, as before."""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock


TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-pdf-reader-")
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_pdf_reader_server_under_test", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)

READS = """
import json, sys
from pathlib import Path
out = Path(sys.argv[2])
(out / "part.musicxml").write_text("<score-partwise/>", encoding="utf-8")
(out / "measure-map.json").write_text('{"source": "pdf-vector-v1"}', encoding="utf-8")
print(json.dumps({"kind": "vector", "bars": 12, "doubtful": [{"bar": 7, "why": ["adds up to 3 of 4 quarters"]}], "arguments": sys.argv[1:]}))
"""


class ReadTheDrawnPartTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.song = self.dir / "0123456789abcdef"
        self.song.mkdir()
        (self.song / "clarinet3-original.pdf").write_bytes(b"%PDF-1.7")
        server.atomic_json(self.song / "manifest.json", {
            "id": self.song.name, "title": "第一首 Tune", "instrument": "cello", "partPdf": "clarinet3-original.pdf", "status": "queued"})
        self.homr = mock.Mock(return_value=("clarinet3.musicxml", "measure-map.json"))
        self.script = self.dir / "reader.py"
        for name, value in {"render_pdf": mock.Mock(return_value=["pages/page-1.png"]), "run_homr": self.homr, "PDF_READER_SCRIPT": self.script,
                            "pdf_reader_python": lambda: Path(sys.executable)}.items():
            patch = mock.patch.object(server, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def process(self, reader: str, job=None) -> dict:
        self.script.write_text(reader, encoding="utf-8")
        server.process_song(self.song, job)
        return server.load_manifest(self.song)

    def test_legacy_positions_are_read_only_and_require_matching_boxes(self) -> None:
        # Match the library handler, which resolves Windows short paths before lookup.
        path = (self.song / "measure-map.json").resolve()
        bars = [dict(pageIndex=0, sequenceIndex=i, rect={"x": i / 2}) for i in range(2)]
        saved = dict(source="pdf-vector-v1", pages=[0], measures=bars)
        path.write_text(json.dumps(saved), encoding="utf-8")
        fresh = dict(saved, measures=[dict(bar, noteStops=[{"beat": 0}]) for bar in bars])
        fresh["measures"][1]["rect"] = {"x": 0.6}
        self.script.write_text(READS.replace('{"source": "pdf-vector-v1"}', json.dumps(fresh)), encoding="utf-8")
        result = server.map_with_note_geometry(path)
        self.assertEqual(result["measures"][0]["noteStops"], [{"beat": 0}])
        self.assertNotIn("noteStops", result["measures"][1])
        self.assertEqual(json.loads(path.read_bytes()), saved)
        self.assertFalse((self.song / "part.musicxml").exists())
        self.script.write_text("raise SystemExit(1)", encoding="utf-8")
        self.assertEqual(server.map_with_note_geometry(path), result)
        (self.song / "clarinet3-original.pdf").write_bytes(b"changed")
        self.assertIsNone(server.map_with_note_geometry(path))

    def test_a_drawn_part_needs_no_recognizer(self) -> None:
        with mock.patch.object(server, "HOMR", self.dir / "not-installed.exe"):
            manifest = self.process(READS)
        self.homr.assert_not_called()
        self.assertEqual((manifest["status"], manifest["error"], manifest["musicXml"], manifest["measureMap"]),
                         ("review", None, "clarinet3.musicxml", "measure-map.json"))
        self.assertEqual((self.song / "clarinet3.musicxml").read_text(encoding="utf-8"), "<score-partwise/>")
        self.assertEqual(json.loads((self.song / "measure-map.json").read_text(encoding="utf-8"))["source"], "pdf-vector-v1")
        self.assertEqual(sorted(p.name for p in self.song.iterdir()),
                         ["clarinet3-original.pdf", "clarinet3-reader.log", "clarinet3.musicxml", "manifest.json", "measure-map.json"])

    def test_the_log_keeps_what_the_reader_was_unsure_of(self) -> None:
        self.process(READS)
        log = json.loads((self.song / "clarinet3-reader.log").read_text(encoding="utf-8"))
        self.assertEqual((log["kind"], log["doubtful"]), ("vector", [{"bar": 7, "why": ["adds up to 3 of 4 quarters"]}]))
        self.assertEqual(log["arguments"][2:], ["--title=第一首 Tune", "--part-name=Cello"])

    def test_a_scan_goes_to_the_recognizer(self) -> None:
        manifest = self.process('import json; print(json.dumps({"kind": "scan"}))')
        self.homr.assert_called_once()
        self.assertEqual(manifest["status"], "review")
        self.assertEqual(json.loads((self.song / "clarinet3-reader.log").read_text(encoding="utf-8")), {"kind": "scan"})

    def test_a_reader_that_fails_never_costs_the_song(self) -> None:
        for name, reader in {"crash": "raise SystemExit(3)", "nothing said": "pass", "not json": "print('hello')", "not an object": "print('[1]')",
                             "claims files it did not write": 'import json; print(json.dumps({"kind": "vector"}))'}.items():
            with self.subTest(name):
                self.homr.reset_mock()
                self.assertEqual(self.process(reader)["status"], "review")
                self.homr.assert_called_once()
                self.assertEqual([p.name for p in self.song.iterdir() if p.is_dir()], [])

    def test_score_and_boxes_are_replaced_together_or_not_at_all(self) -> None:
        old = {"clarinet3.musicxml": "the score before", "measure-map.json": "its boxes"}
        real = server.replace_when_unread
        for held in old:  # by another device that is reading it, for longer than anyone waits
            with self.subTest(held):
                for name, text in old.items():
                    (self.song / name).write_text(text, encoding="utf-8")
                failed = []

                def refuse(temporary: Path, path: Path) -> None:
                    if path.name == held and not failed:
                        failed.append(path)
                        raise PermissionError(13, "in use", str(path))
                    real(temporary, path)

                self.homr.side_effect = RuntimeError("no recognizer either")
                with mock.patch.object(server, "replace_when_unread", refuse):
                    self.assertEqual(self.process(READS)["status"], "error")
                self.assertEqual(failed, [self.song / held])
                self.assertEqual({name: (self.song / name).read_text(encoding="utf-8") for name in old}, old)

    def test_a_reader_that_hangs_is_given_up(self) -> None:
        with mock.patch.object(server, "MAX_PDF_READER_SECONDS", 1):
            began = time.monotonic()
            self.assertEqual(self.process("import time; time.sleep(60)")["status"], "review")
        self.assertLess(time.monotonic() - began, 20)
        self.homr.assert_called_once()

    def test_without_its_runtime_every_part_is_recognized(self) -> None:
        with mock.patch.object(server, "pdf_reader_python", lambda: None), mock.patch.object(server, "ensure_homr_ready") as ready:
            self.assertEqual(self.process("raise SystemExit('must not run')")["status"], "review")
        ready.assert_called_once()  # before any page is rendered, as it always was
        self.homr.assert_called_once()
        self.assertFalse((self.song / "clarinet3-reader.log").exists())

    def test_a_log_that_cannot_be_written_does_not_cost_the_score(self) -> None:
        (self.song / "clarinet3-reader.log").mkdir()
        self.assertEqual(self.process(READS)["status"], "review")
        self.homr.assert_not_called()

    def test_deleting_the_song_while_it_reads_is_a_cancellation(self) -> None:
        def cancelled(*_args, **_kwargs):
            for path in self.song.iterdir():
                if path.is_file():
                    path.unlink()
            raise server.ProcessingCancelled("辨識已取消")
        with mock.patch.object(server, "run_managed_process", cancelled), self.assertRaises(server.ProcessingCancelled):
            server.read_drawn_part(self.song, self.song / "clarinet3-original.pdf", "clarinet3", title="x", instrument_id="clarinet3",
                                   job=server.ProcessingJob(self.song.name))
        self.assertEqual(list(self.song.iterdir()), [])

    def test_cancelling_while_it_reads_starts_no_recognizer(self) -> None:
        started = self.dir / "started"
        self.script.write_text(f"import time; open({str(started)!r}, 'w').close(); time.sleep(60)", encoding="utf-8")
        job = server.ProcessingJob(self.song.name)
        thread = threading.Thread(target=server.process_song, args=(self.song, job))
        thread.start()
        deadline = time.monotonic() + 20
        while not started.exists() and time.monotonic() < deadline:
            time.sleep(.02)
        job.cancel()
        thread.join(20)
        self.assertFalse(thread.is_alive())
        self.assertEqual(server.load_manifest(self.song)["status"], "cancelled")
        self.homr.assert_not_called()
        self.assertEqual([p.name for p in self.song.iterdir() if p.is_dir()], [])


class ReaderRuntimeTests(unittest.TestCase):
    def test_every_instrument_has_a_name_for_the_score(self) -> None:
        self.assertEqual(set(server.PDF_READER_PART_NAMES), set(server.INSTRUMENTS))

    def test_it_is_looked_for_beside_the_installation_and_can_be_pointed_elsewhere(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "installation"
            python = Path(folder) / server.PDF_READER_RUNTIME / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            elsewhere = Path(folder) / "elsewhere.exe"
            with mock.patch.object(server, "ROOT", root), mock.patch.dict(os.environ):
                os.environ.pop("CLARINET_PDF_READER", None)
                self.assertIsNone(server.pdf_reader_python())
                self.assertFalse(server.health_payload("127.0.0.1")["pdfReaderReady"])
                python.parent.mkdir(parents=True)
                python.touch()
                self.assertEqual(server.pdf_reader_python(), python)
                self.assertTrue(server.health_payload("127.0.0.1")["pdfReaderReady"])
                os.environ["CLARINET_PDF_READER"] = str(elsewhere)
                self.assertIsNone(server.pdf_reader_python())
                elsewhere.touch()
                self.assertEqual(server.pdf_reader_python(), elsewhere)


if __name__ == "__main__":
    unittest.main()
