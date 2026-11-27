#!/usr/bin/env python3
"""Reject private data and stale files from a portable public release."""

from __future__ import annotations

import argparse
import re
from pathlib import Path


REQUIRED_FILES = {
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "build-info.json",
    "server.py",
    "public-site/app.css",
    "public-site/app.js",
    "public-site/cuescore-source.tar.gz",
    "public-site/index.html",
    "public-site/LICENSE.txt",
    "public-site/pdf.worker.min.mjs",
    "public-site/THIRD_PARTY_NOTICES.md",
    "public-site/使用說明.txt",
    "使用說明.txt",
    "run-windows.py",
    "start-windows.cmd",
    "test_windows_adapter.py",
    "test_source_archive.py",
    "test_review_regressions.py",
    "test_windows_native.py",
}

ROOT_FILES = {
    "tray-windows.ps1", "install-tray.ps1", "test_tray.ps1", "DEPLOYMENT.json",
    ".release-output",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "build-info.json",
    "server.py",
    "使用說明.txt",
    "run-windows.py",
    "start-windows.cmd",
    "test_windows_adapter.py",
    "test_source_archive.py",
    "test_review_regressions.py",
    "test_windows_native.py",
}

SITE_FILES = {
    "app.css",
    "app.js",
    "cuescore-source.tar.gz",
    "index.html",
    "LICENSE.txt",
    "pdf.worker.min.mjs",
    "THIRD_PARTY_NOTICES.md",
    "使用說明.txt",
}
TEXT_SUFFIXES = {".command", ".css", ".html", ".js", ".json", ".md", ".py", ".txt"}
PERSONAL_HOME_PATH = re.compile(
    r"/Users/(?!Shared(?:/|\b))[A-Za-z0-9._-]+/"
)
FIXED_LOCAL_HOSTNAME = re.compile(r"\b[A-Za-z0-9-]+\.local(?::\d+)?\b")


def _allowed(relative: Path) -> bool:
    parts = relative.parts
    if len(parts) == 1:
        return relative.name in ROOT_FILES
    if parts[0] == "homr-runtime":
        return True
    if parts[0] == "bin":
        return False
    if parts[0] != "public-site":
        return False
    if len(parts) == 2:
        return parts[1] in SITE_FILES
    if parts[1] == "chunks":
        return len(parts) == 3 and relative.suffix == ".js"
    if parts[1] == "audio":
        return relative.suffix.lower() in {".wav", ".md"}
    return False


def release_violations(root: Path) -> list[str]:
    """Return every reason a directory is unsafe to publish."""

    root = root.resolve()
    violations: list[str] = []
    if not root.is_dir():
        return [f"release directory does not exist: {root}"]

    present_files: set[str] = set()
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root)
        label = relative.as_posix()
        if path.is_symlink():
            violations.append(f"symbolic link is not allowed: {label}")
            continue
        if not path.is_file():
            continue
        present_files.add(label)
        if not _allowed(relative):
            violations.append(f"unexpected release file: {label}")
            continue
        if (
            relative.parts[0] == "homr-runtime"
            or label == "public-site/pdf.worker.min.mjs"
            or path.suffix.lower() not in TEXT_SUFFIXES
        ):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        if PERSONAL_HOME_PATH.search(text):
            violations.append(f"private marker '/Users/<personal>/' in {label}")
        if FIXED_LOCAL_HOSTNAME.search(text):
            violations.append(f"fixed personal .local hostname in {label}")

    for required in sorted(REQUIRED_FILES - present_files):
        violations.append(f"required release file is missing: {required}")
    if not any(name.startswith("public-site/audio/") and name.endswith(".wav") for name in present_files):
        violations.append("required instrument audio is missing")
    return violations


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", type=Path)
    args = parser.parse_args()
    violations = release_violations(args.release)
    if violations:
        for violation in violations:
            print(violation)
        return 1
    print(f"公開版資料邊界檢查通過：{args.release}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
