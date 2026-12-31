#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import tempfile
import os
import unittest
from pathlib import Path


RELEASE_AUDIT_PATH = Path(__file__).parents[1] / "verify_public_release.py"
SPEC = importlib.util.spec_from_file_location("clarinet_release_audit", RELEASE_AUDIT_PATH)
assert SPEC and SPEC.loader
release_audit = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release_audit)


def write_minimum_release(root: Path) -> None:
    files = {relative: "safe synthetic release file" for relative in release_audit.REQUIRED_FILES}
    files["public-site/audio/clarinet.wav"] = "wave"
    for relative, content in files.items():
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")


class PublicReleaseTests(unittest.TestCase):
    def test_minimum_allowlisted_release_is_publishable(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
            root = Path(directory)
            write_minimum_release(root)
            self.assertEqual(release_audit.release_violations(root), [])

    def test_required_files_cover_the_windows_release(self) -> None:
        for required in (
            "server.py", "run-windows.py", "start-windows.cmd", "build-info.json", "tray-windows.ps1",
            "test_source_archive.py", "LICENSE", "使用說明.txt", "public-site/app.js", "public-site/app.css",
            "public-site/index.html", "public-site/pdf.worker.min.mjs", "public-site/cuescore-source.tar.gz",
            "public-site/pdfjs/wasm/jbig2.wasm", "public-site/pdfjs/wasm/jbig2_nowasm_fallback.js",
            "public-site/pdfjs/wasm/openjpeg.wasm", "public-site/pdfjs/wasm/openjpeg_nowasm_fallback.js",
            "public-site/pdfjs/wasm/qcms_bg.wasm", "public-site/pdfjs/wasm/LICENSE_JBIG2",
            "public-site/pdfjs/wasm/LICENSE_OPENJPEG", "public-site/pdfjs/wasm/LICENSE_QCMS",
            "read_vector_part.py", "vector_read/read.py", "vector_read/signs.json",
        ):
            self.assertIn(required, release_audit.REQUIRED_FILES)

    def test_every_missing_required_file_is_reported(self) -> None:
        for missing in sorted(release_audit.REQUIRED_FILES):
            with self.subTest(missing=missing), tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
                root = Path(directory)
                write_minimum_release(root)
                (root / missing).unlink()

                violations = release_audit.release_violations(root)

                self.assertIn(f"required release file is missing: {missing}", violations)

    def test_missing_instrument_audio_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
            root = Path(directory)
            write_minimum_release(root)
            (root / "public-site" / "audio" / "clarinet.wav").unlink()

            self.assertIn("required instrument audio is missing", release_audit.release_violations(root))

    def test_unlisted_files_beside_runtime_and_site_files_are_rejected(self) -> None:
        for extra in (
            "extra.py", "start-windows.ps1", "windows/server.py", "public-site/extra.js",
            "public-site/chunks/nested/app.js", "public-site/audio/notes.txt", "bin/tool.exe",
            "public-site/pdfjs/wasm/quickjs-eval.wasm", "public-site/pdfjs/cmaps/extra.txt",
            "public-site/pdfjs/standard_fonts/nested/font.ttf", "public-site/pdfjs/other/file.bin",
            "vector_read/extra.py", "vector_read/nested/read.py",
        ):
            with self.subTest(extra=extra), tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
                root = Path(directory)
                write_minimum_release(root)
                (root / extra).parent.mkdir(parents=True, exist_ok=True)
                (root / extra).write_text("synthetic", encoding="utf-8")

                violations = release_audit.release_violations(root)

                self.assertIn(f"unexpected release file: {extra}", violations)

    def test_score_material_and_stale_directories_are_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
            root = Path(directory)
            write_minimum_release(root)
            (root / "public-site" / "private-score.pdf").write_bytes(b"%PDF-private")
            (root / "library").mkdir()
            (root / "library" / "manifest.json").write_text("{}", encoding="utf-8")

            violations = release_audit.release_violations(root)

            self.assertTrue(any("private-score.pdf" in item for item in violations))
            self.assertTrue(any("library/manifest.json" in item for item in violations))

    @unittest.skipIf(os.name == "nt", "POSIX mode bits or privileged symlink creation; Windows runtime tested separately")
    def test_personal_machine_paths_and_symlinks_are_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
            root = Path(directory)
            write_minimum_release(root)
            (root / "使用說明.txt").write_text(
                "Run /Users/example/private-runtime or " + "Family-Mac" + ".local:3000",
                encoding="utf-8",
            )
            (root / "public-site" / "audio" / "linked.wav").symlink_to("clarinet.wav")

            violations = release_audit.release_violations(root)

            self.assertTrue(any("/Users/<personal>/" in item for item in violations))
            self.assertTrue(any(".local hostname" in item for item in violations))
            self.assertTrue(any("symbolic link" in item for item in violations))

    def test_shared_install_path_is_not_personal_data(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
            root = Path(directory)
            write_minimum_release(root)
            (root / "server.py").write_text(
                "ROOT = '/Users/Shared/單簧管練習室'", encoding="utf-8"
            )

            self.assertEqual(release_audit.release_violations(root), [])

    def test_powershell_and_batch_runtime_files_are_scanned(self) -> None:
        for name in ("tray-windows.ps1", "start-windows.cmd"):
            with self.subTest(name=name), tempfile.TemporaryDirectory(prefix="clarinet-release-") as directory:
                root = Path(directory)
                write_minimum_release(root)
                (root / name).write_text(
                    "Set-Location /" + "Users/private-account/runtime", encoding="utf-8"
                )

                violations = release_audit.release_violations(root)

                self.assertIn(f"private marker '/Users/<personal>/' in {name}", violations)


if __name__ == "__main__":
    unittest.main()
