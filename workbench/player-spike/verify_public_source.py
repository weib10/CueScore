#!/usr/bin/env python3
"""Audit a history-free CueScore source snapshot before publication."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path


# The file lists live in release-files.json at the root of the tree that holds
# this verifier, never in the snapshot being audited.
RELEASE_FILES_PATH = Path(__file__).resolve().parents[2] / "release-files.json"
_LISTS = json.loads(RELEASE_FILES_PATH.read_text(encoding="utf-8"))
_SOURCE = _LISTS["source"]

ROOT_FILES = frozenset(_SOURCE["rootFiles"])
WINDOWS_FILES = frozenset(_LISTS["release"]["runtimeFiles"]) | frozenset(_SOURCE["windowsSourceOnly"])
PLAYER_ROOT_FILES = frozenset(_SOURCE["playerRootFiles"])
BACKEND_DATA_FILES = frozenset(_SOURCE["backendDataFiles"])
SITE_ROOT_FILES = frozenset(_SOURCE["siteRootFiles"])
SITE_DIRECTORY_SUFFIXES = {
    directory: frozenset(suffixes) for directory, suffixes in _SOURCE["siteDirectories"].items()
}
REQUIRED_FILES = frozenset(_SOURCE["requiredFiles"])
TEXT_SUFFIXES = {
    "",
    ".applescript",
    ".cmd",
    ".command",
    ".css",
    ".html",
    ".json",
    ".lock",
    ".md",
    ".mjs",
    ".musicxml",
    ".ps1",
    ".py",
    ".swift",
    ".ts",
    ".tsx",
    ".txt",
    ".yaml",
    ".yml",
}
SYNTHETIC_FIXTURE_FILES = {
    "clarinet-sprite.musicxml",
    "gate2-test.mid",
    "gate2-test.musicxml",
    "instrument-sample-scores/bassoon.musicxml",
    "instrument-sample-scores/electric-bass.musicxml",
    "instrument-sample-scores/electric-guitar.musicxml",
    "instrument-sample-scores/flute.musicxml",
    "instrument-sample-scores/horn.musicxml",
    "instrument-sample-scores/oboe.musicxml",
    "instrument-sample-scores/piccolo.musicxml",
    "instrument-sample-scores/sax.musicxml",
    "instrument-sample-scores/timpani.musicxml",
    "instrument-sample-scores/trombone.musicxml",
    "instrument-sample-scores/trumpet.musicxml",
    "instrument-sample-scores/tuba.musicxml",
}
PERSONAL_HOME_PATH = re.compile(
    r"/Users/(?!(?:Shared|example)(?:/|\b))[A-Za-z0-9._-]+/"
)
FIXED_LOCAL_HOSTNAME = re.compile(r"\b[A-Za-z0-9-]+\.local(?::\d+)?\b")
FORBIDDEN_NAMES = {
    ".env",
    "access-control.json",
    "credentials.json",
    "realSong.ts",
    "youtube-library.json",
}


def allowed_source_path(relative: Path) -> bool:
    """Return whether a file is part of the deliberately public source tree."""

    parts = relative.parts
    if relative.suffix in {".command", ".applescript", ".swift"}:
        return False
    if len(parts) == 1:
        return relative.name in ROOT_FILES
    if parts[0] == "windows":
        return len(parts) == 2 and relative.name in WINDOWS_FILES
    if parts[:2] == (".github", "workflows"):
        return len(parts) == 3 and relative.suffix in {".yml", ".yaml"}
    if parts[0] == "docs":
        return relative.suffix == ".md"
    if parts[:2] == ("workbench", "omr-spike"):
        return relative.name == "README.md" or relative.suffix == ".py"
    if parts[:2] != ("workbench", "player-spike"):
        return False

    player_parts = parts[2:]
    if len(player_parts) == 1:
        return player_parts[0] in PLAYER_ROOT_FILES
    section = player_parts[0]
    if section == "backend":
        return (
            relative.suffix in {".command", ".py", ".swift"}
            or Path(*player_parts[1:]).as_posix() in BACKEND_DATA_FILES
        )
    if section == "desktop-app":
        return relative.suffix == ".applescript"
    if section == "docs":
        return relative.suffix == ".py"
    if section == "fixtures":
        return (
            relative.suffix == ".py"
            or Path(*player_parts[1:]).as_posix() in SYNTHETIC_FIXTURE_FILES
        )
    if section == "portable-src":
        return relative.suffix in {".command", ".html", ".ts", ".tsx", ".txt"}
    if section != "site":
        return False

    site_parts = player_parts[1:]
    if len(site_parts) == 1:
        return site_parts[0] in SITE_ROOT_FILES
    if site_parts[0] in SITE_DIRECTORY_SUFFIXES:
        return relative.suffix in SITE_DIRECTORY_SUFFIXES[site_parts[0]]
    if site_parts[:2] == ("public", "audio"):
        return relative.suffix.lower() in {".md", ".wav"}
    return site_parts == ("public", "pdf.worker.min.mjs")


def source_violations(root: Path) -> list[str]:
    """Return every reason a source snapshot is unsafe or incomplete."""

    root = root.resolve()
    if not root.is_dir():
        return [f"source directory does not exist: {root}"]
    violations: list[str] = []
    present_files: set[str] = set()
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root)
        label = relative.as_posix()
        if path.is_symlink():
            violations.append(f"symbolic link is not allowed: {label}")
            continue
        if path.name == ".git" and path.is_dir():
            violations.append("Git history is not allowed in an exported source snapshot")
            continue
        if not path.is_file():
            continue
        present_files.add(label)
        if path.name in FORBIDDEN_NAMES:
            violations.append(f"private runtime or obsolete file is not allowed: {label}")
            continue
        if not allowed_source_path(relative):
            violations.append(f"unexpected public source file: {label}")
            continue
        if label == "workbench/player-spike/site/public/pdf.worker.min.mjs":
            continue
        if path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        if PERSONAL_HOME_PATH.search(text):
            violations.append(f"personal home path in {label}")
        if FIXED_LOCAL_HOSTNAME.search(text):
            violations.append(f"fixed personal .local hostname in {label}")

    for required in sorted(REQUIRED_FILES - present_files):
        violations.append(f"required public source file is missing: {required}")
    return violations


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    violations = source_violations(args.source)
    if violations:
        for violation in violations:
            print(violation)
        return 1
    print(f"公開原始碼邊界檢查通過：{args.source}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
