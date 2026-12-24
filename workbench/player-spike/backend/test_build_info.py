#!/usr/bin/env python3
"""What a build is made of: the source commit build-windows.py records and the server reports, and the packages it bundles."""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock


TEST_ROOT = tempfile.TemporaryDirectory(prefix="clarinet-build-info-")
os.environ["CLARINET_ROOT"] = TEST_ROOT.name
SERVER_PATH = Path(__file__).with_name("server.py")
SPEC = importlib.util.spec_from_file_location("clarinet_build_info_server_under_test", SERVER_PATH)
assert SPEC and SPEC.loader
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)

BUILD_SCRIPT = Path(__file__).resolve().parents[3] / "build-windows.py"
BUILD_SPEC = importlib.util.spec_from_file_location("clarinet_build_windows_under_test", BUILD_SCRIPT)
assert BUILD_SPEC and BUILD_SPEC.loader
build = importlib.util.module_from_spec(BUILD_SPEC)
BUILD_SPEC.loader.exec_module(build)

# A repository of its own in a temporary directory: no global Git configuration is read or needed.
GIT_ENV = {
    **os.environ,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_AUTHOR_NAME": "Synthetic Tester",
    "GIT_AUTHOR_EMAIL": "tester@example.invalid",
    "GIT_COMMITTER_NAME": "Synthetic Tester",
    "GIT_COMMITTER_EMAIL": "tester@example.invalid",
}


def git(root: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True, env=GIT_ENV).stdout.strip()


def make_repository(root: Path) -> str:
    """A committed tree with the three files the build itself rewrites; returns the short sha."""
    (root / "windows").mkdir(parents=True)
    for relative in ("README.md", "DEPLOYMENT.json", "windows/build-info.json", "windows/server.py"):
        (root / relative).write_text("committed\n", encoding="utf-8")
    git(root, "init", "-q")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "Synthetic commit")
    return git(root, "rev-parse", "--short", "HEAD")


class InstalledPackagesTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory(prefix="clarinet-packages-")
        self.addCleanup(directory.cleanup)
        self.site = Path(directory.name)
        (self.site / "pnpm-lock.yaml").write_bytes(b"lockfileVersion: '9.0'\nplayer: 2\n")

    def install(self, lock: bytes) -> None:
        """What pnpm leaves behind: the lock file it installed from."""
        (self.site / "node_modules/.pnpm").mkdir(parents=True)
        (self.site / "node_modules/.pnpm/lock.yaml").write_bytes(lock)

    def test_the_packages_the_lock_file_asks_for_are_current(self) -> None:
        self.install(b"lockfileVersion: '9.0'\nplayer: 2\n")
        self.assertTrue(build.packages_are_current(self.site))

    def test_packages_from_before_the_lock_file_changed_are_not(self) -> None:
        self.install(b"lockfileVersion: '9.0'\nplayer: 1\n")
        self.assertFalse(build.packages_are_current(self.site))

    def test_no_packages_are_not_current(self) -> None:
        self.assertFalse(build.packages_are_current(self.site))

    def test_a_checkout_with_windows_line_ends_is_the_same_lock_file(self) -> None:
        self.install(b"lockfileVersion: '9.0'\nplayer: 2\n")
        (self.site / "pnpm-lock.yaml").write_bytes(b"lockfileVersion: '9.0'\r\nplayer: 2\r\n")
        self.assertTrue(build.packages_are_current(self.site))


class SourceCommitTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory(prefix="clarinet-commit-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        # Stop Git from finding a repository above the temporary directory.
        patcher = mock.patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": str(self.root.parent)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_clean_tree_gives_the_short_sha(self) -> None:
        sha = make_repository(self.root)
        self.assertRegex(sha, r"^[0-9a-f]{7,}$")
        self.assertEqual(build.source_commit(self.root), sha)

    def test_a_modified_tracked_file_marks_the_build_dirty(self) -> None:
        sha = make_repository(self.root)
        (self.root / "README.md").write_text("changed\n", encoding="utf-8")
        self.assertEqual(build.source_commit(self.root), sha + "+dirty")

    def test_a_new_untracked_file_marks_the_build_dirty(self) -> None:
        sha = make_repository(self.root)
        (self.root / "new-file.txt").write_text("not committed\n", encoding="utf-8")
        self.assertEqual(build.source_commit(self.root), sha + "+dirty")

    def test_the_files_the_build_rewrites_do_not_count_as_changes(self) -> None:
        # build-windows.py overwrites these from other sources, so their state never reaches the release;
        # test-windows.ps1 also refreshes windows/server.py before a release build.
        sha = make_repository(self.root)
        for relative in ("DEPLOYMENT.json", "windows/build-info.json", "windows/server.py"):
            (self.root / relative).write_text("rewritten\n", encoding="utf-8")
        self.assertEqual(build.source_commit(self.root), sha)

    def test_a_tree_outside_git_has_no_commit(self) -> None:
        (self.root / "README.md").write_text("exported\n", encoding="utf-8")
        self.assertIsNone(build.source_commit(self.root))

    def test_a_tree_inside_some_other_repository_has_no_commit(self) -> None:
        # An exported source archive unpacked inside an unrelated checkout must not report that checkout.
        make_repository(self.root)
        nested = self.root / "unpacked-source"
        nested.mkdir()
        self.assertIsNone(build.source_commit(nested))

    def test_a_machine_without_git_has_no_commit(self) -> None:
        make_repository(self.root)
        with mock.patch.object(build.subprocess, "run", side_effect=FileNotFoundError("git")):
            self.assertIsNone(build.source_commit(self.root))

    def test_build_info_carries_the_version_and_the_commit(self) -> None:
        self.assertEqual(build.build_info("v1", "abc1234+dirty"), {"version": "v1", "commit": "abc1234+dirty"})
        self.assertEqual(build.build_info("v1", None), {"version": "v1"})


class ServerBuildInfoTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory(prefix="clarinet-build-info-file-")
        self.addCleanup(directory.cleanup)
        self.info = Path(directory.name) / "build-info.json"
        patcher = mock.patch.object(server, "BUILD_INFO_FILE", self.info)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_commit_is_read_from_build_info(self) -> None:
        self.info.write_text(json.dumps({"version": "v1", "commit": "abc1234+dirty"}), encoding="utf-8")
        self.assertEqual(server.app_version(), "v1")
        self.assertEqual(server.app_commit(), "abc1234+dirty")

    def test_an_older_build_info_without_a_commit_still_works(self) -> None:
        self.info.write_text(json.dumps({"version": "v1"}), encoding="utf-8")
        self.assertEqual(server.app_version(), "v1")
        self.assertIsNone(server.app_commit())

    def test_a_missing_or_broken_build_info_has_no_commit(self) -> None:
        self.assertIsNone(server.app_commit())
        self.info.write_text("{not json", encoding="utf-8")
        self.assertIsNone(server.app_commit())
        self.info.write_text(json.dumps(["not", "an", "object"]), encoding="utf-8")
        self.assertIsNone(server.app_commit())

    def test_health_reports_the_commit_beside_the_version(self) -> None:
        self.info.write_text(json.dumps({"version": "v1", "commit": "abc1234"}), encoding="utf-8")
        with mock.patch.object(server, "homr_installation_status", return_value=(True, "shared")):
            health = server.health_payload("127.0.0.1")
        self.assertEqual(health["appVersion"], "v1")
        self.assertEqual(health["appCommit"], "abc1234")


if __name__ == "__main__":
    unittest.main()
