#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path


AUDIT_PATH = Path(__file__).parents[1] / "verify_public_source.py"
SPEC = importlib.util.spec_from_file_location("clarinet_source_audit", AUDIT_PATH)
assert SPEC and SPEC.loader
source_audit = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(source_audit)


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


if __name__ == "__main__":
    unittest.main()
