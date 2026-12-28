#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


AUDIT_PATH = Path(__file__).parents[1] / "verify_public_source.py"
SPEC = importlib.util.spec_from_file_location("clarinet_source_audit", AUDIT_PATH)
assert SPEC and SPEC.loader
source_audit = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(source_audit)
RELEASE_FILES = json.loads(source_audit.RELEASE_FILES_PATH.read_text(encoding="utf-8"))


def write_minimum_source(root: Path) -> None:
    for relative in source_audit.REQUIRED_FILES:
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("safe synthetic source", encoding="utf-8")


class PublicSourceTests(unittest.TestCase):
    def test_minimum_allowlisted_source_is_safe(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-source-") as directory:
            root = Path(directory)
            write_minimum_source(root)

            self.assertEqual(source_audit.source_violations(root), [])

    def test_score_outside_synthetic_fixtures_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-source-") as directory:
            root = Path(directory)
            write_minimum_source(root)
            private_score = root / "workbench" / "player-spike" / "portable-src" / "score.musicxml"
            private_score.write_text("<score-partwise/>", encoding="utf-8")

            violations = source_audit.source_violations(root)

            self.assertTrue(any("score.musicxml" in item for item in violations))

    def test_new_fixture_score_requires_an_explicit_allowlist_entry(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-source-") as directory:
            root = Path(directory)
            write_minimum_source(root)
            unreviewed = root / "workbench" / "player-spike" / "fixtures" / "unreviewed.musicxml"
            unreviewed.parent.mkdir(parents=True, exist_ok=True)
            unreviewed.write_text("<score-partwise/>", encoding="utf-8")

            violations = source_audit.source_violations(root)

            self.assertTrue(any("unreviewed.musicxml" in item for item in violations))

    def test_unlisted_files_in_listed_directories_are_rejected(self) -> None:
        for extra in (
            "extra.py",
            "windows/extra.py",
            "windows/nested/server.py",
            "workbench/player-spike/extra.py",
            "workbench/player-spike/site/extra.config.ts",
            "workbench/player-spike/site/unlisted-dir/flow.spec.ts",
            "workbench/player-spike/site/app/notes.txt",
            "workbench/player-spike/site/public/extra.mjs",
        ):
            with self.subTest(extra=extra), tempfile.TemporaryDirectory(prefix="clarinet-source-") as directory:
                root = Path(directory)
                write_minimum_source(root)
                (root / extra).parent.mkdir(parents=True, exist_ok=True)
                (root / extra).write_text("safe synthetic source", encoding="utf-8")

                violations = source_audit.source_violations(root)

                self.assertIn(f"unexpected public source file: {extra}", violations)

    def test_every_missing_required_file_is_reported(self) -> None:
        for missing in sorted(source_audit.REQUIRED_FILES):
            with self.subTest(missing=missing), tempfile.TemporaryDirectory(prefix="clarinet-source-") as directory:
                root = Path(directory)
                write_minimum_source(root)
                (root / missing).unlink()

                violations = source_audit.source_violations(root)

                self.assertIn(f"required public source file is missing: {missing}", violations)

    def test_release_file_list_is_part_of_the_public_source(self) -> None:
        self.assertIn("release-files.json", source_audit.REQUIRED_FILES)
        self.assertTrue(source_audit.allowed_source_path(Path("release-files.json")))

    def test_release_inputs_are_public_source_files(self) -> None:
        release = RELEASE_FILES["release"]
        for name in release["runtimeFiles"]:
            self.assertEqual(Path(name).name, name)
            self.assertTrue(source_audit.allowed_source_path(Path("windows", name)), name)
        copied = list(release["rootFiles"].values()) + list(release["siteFiles"].values())
        copied += [part for parts in release["concatenatedSiteFiles"].values() for part in parts]
        copied += list(release["packageFiles"].values())
        for relative in copied:
            if "node_modules" in Path(relative).parts:
                continue
            self.assertTrue(source_audit.allowed_source_path(Path(relative)), relative)

    def test_every_module_beside_the_server_is_released(self) -> None:
        # A module that is not listed would work here and be missing on the service's machine.
        root = source_audit.RELEASE_FILES_PATH.parent
        backend = root / "workbench/player-spike/backend"
        found = {path.relative_to(root).as_posix() for path in [backend / "song_opening.py", backend / "read_vector_part.py", *(backend / "vector_read").iterdir()] if path.is_file()}
        self.assertEqual(found, set(RELEASE_FILES["release"]["packageFiles"].values()))

    def test_only_the_named_data_files_may_sit_beside_the_backend(self) -> None:
        backend = Path("workbench/player-spike/backend")
        self.assertTrue(source_audit.allowed_source_path(backend / "vector_read/signs.json"))
        for unlisted in ("notes.json", "vector_read/part.json", "vector_read/part.pdf"):
            self.assertFalse(source_audit.allowed_source_path(backend / unlisted), unlisted)

    def test_every_site_stylesheet_is_joined_into_app_css(self) -> None:
        # A stylesheet that is not listed would pass the source allowlist but never reach app.css.
        root = source_audit.RELEASE_FILES_PATH.parent
        listed = RELEASE_FILES["release"]["concatenatedSiteFiles"]["app.css"]
        self.assertEqual(len(listed), len(set(listed)))
        found = {path.relative_to(root).as_posix() for path in (root / "workbench/player-spike/site/app").rglob("*.css")}
        self.assertEqual(found, set(listed))

    def test_site_directory_rules_do_not_shadow_public_assets(self) -> None:
        self.assertNotIn("public", source_audit.SITE_DIRECTORY_SUFFIXES)

    def test_personal_paths_hostnames_and_git_history_are_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clarinet-source-") as directory:
            root = Path(directory)
            write_minimum_source(root)
            (root / "README.md").write_text(
                "Use /" + "Users/private-account/project at " + "Family-Mac" + ".local:3000",
                encoding="utf-8",
            )
            (root / ".git").mkdir()

            violations = source_audit.source_violations(root)

            self.assertTrue(any("personal home path" in item for item in violations))
            self.assertTrue(any(".local hostname" in item for item in violations))
            self.assertTrue(any("Git history" in item for item in violations))

    def test_powershell_and_batch_files_are_scanned(self) -> None:
        for relative in ("test-windows.ps1", "windows/start-windows.cmd"):
            with self.subTest(relative=relative), tempfile.TemporaryDirectory(prefix="clarinet-source-") as directory:
                root = Path(directory)
                write_minimum_source(root)
                target = root / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("Set-Location /" + "Users/private-account/project", encoding="utf-8")

                violations = source_audit.source_violations(root)

                self.assertIn(f"personal home path in {relative}", violations)

    def test_every_tracked_file_is_allowlisted(self) -> None:
        # Export skips files outside the allowlist without an error, so a new
        # tracked file that nobody listed would silently vanish from the archive.
        repository = Path(__file__).resolve().parents[3]
        if not (repository / ".git").exists():
            self.skipTest("not a Git checkout")
        git = shutil.which("git")
        if not git:
            self.skipTest("git is not installed")
        listed = subprocess.run(
            [git, "ls-files", "-z"], cwd=repository, capture_output=True, check=True,
        ).stdout.decode("utf-8")
        tracked = [name for name in listed.split("\0") if name]

        self.assertTrue(tracked)
        unlisted = [name for name in tracked if not source_audit.allowed_source_path(Path(name))]
        self.assertEqual(unlisted, [])


if __name__ == "__main__":
    unittest.main()
