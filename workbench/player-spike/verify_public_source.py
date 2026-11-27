#!/usr/bin/env python3
"""Audit a history-free CueScore source snapshot before publication."""

from __future__ import annotations

import argparse
import re
from pathlib import Path


ROOT_FILES = {
    "DEPLOYMENT.json",
    "build-windows.py",
    "test-windows.ps1",
    ".gitignore",
    "AGENTS.md",
    "CONTRIBUTING.md",
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
}
PLAYER_ROOT_FILES = {
    "README.md",
    "build-portable.command",
    "bundle-homr-runtime.command",
    "deploy-portable.command",
    "export-public-source.py",
    "homr-requirements.lock",
    "link-portable-dependencies.mjs",
    "prepare-build-environment.command",
    "start-player.command",
    "verify_public_release.py",
    "verify_public_source.py",
}
REQUIRED_FILES = {
    ".github/workflows/ci.yml",
    ".gitignore",
    "CONTRIBUTING.md",
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
    "workbench/player-spike/backend/server.py",
    "workbench/player-spike/homr-requirements.lock",
    "workbench/player-spike/link-portable-dependencies.mjs",
    "workbench/player-spike/portable-src/LibraryApp.tsx",
    "workbench/player-spike/site/app/globals.css",
    "workbench/player-spike/site/package.json",
    "workbench/player-spike/site/pnpm-lock.yaml",
}
TEXT_SUFFIXES = {
    "",
    ".applescript",
    ".command",
    ".css",
    ".html",
    ".json",
    ".lock",
    ".md",
    ".mjs",
    ".musicxml",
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
        return len(parts) == 2 and relative.name in {
            "server.py", "run-windows.py", "start-windows.cmd", "build-info.json", "tray-windows.ps1", "install-tray.ps1",
            "homr-requirements.lock", "test_windows_adapter.py", "test_source_archive.py", "test_review_regressions.py", "test_windows_native.py", "test_tray.ps1", "README.md",
        }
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
        return relative.suffix in {".command", ".py", ".swift"}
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
        return site_parts[0] in {
            ".gitignore",
            "README.md",
            "eslint.config.mjs",
            "next-env.d.ts",
            "next.config.ts",
            "package.json",
            "pnpm-lock.yaml",
            "postcss.config.mjs",
            "tsconfig.json",
            "vite.config.ts",
        }
    if site_parts[0] == "app":
        return relative.suffix in {".css", ".ts", ".tsx"}
    if site_parts[0] == "tests":
        return relative.suffix == ".mjs"
    if site_parts[0] == "worker":
        return relative.suffix == ".ts"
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
