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
    files = {
        "LICENSE": "AGPL",
        "THIRD_PARTY_NOTICES.md": "Third-party software",
        "build-info.json": "{}",
        "server.py": "print('server')",
        "public-site/app.css": "body {}",
        "public-site/app.js": "export {};",
        "public-site/audio/clarinet.wav": "wave",
        "public-site/cuescore-source.tar.gz": "source archive",
        "public-site/index.html": "<main></main>",
        "public-site/LICENSE.txt": "AGPL",
        "public-site/pdf.worker.min.mjs": "export {};",
        "public-site/THIRD_PARTY_NOTICES.md": "Third-party software",
        "public-site/使用說明.txt": "本機使用說明",
        "使用說明.txt": "本機使用說明",
        "run-windows.py": "entrypoint",
        "start-windows.cmd": "launcher",
        "test_windows_adapter.py": "test",
        "test_source_archive.py": "test",
        "test_review_regressions.py": "test",
        "test_windows_native.py": "test",
    }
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


if __name__ == "__main__":
    unittest.main()
