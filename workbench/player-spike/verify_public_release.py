#!/usr/bin/env python3
"""Reject private data and stale files from a portable public release."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path


# The file list lives in release-files.json at the root of the tree that holds
# this verifier, never in the directory being audited.
RELEASE_FILES_PATH = Path(__file__).resolve().parents[2] / "release-files.json"
_RELEASE = json.loads(RELEASE_FILES_PATH.read_text(encoding="utf-8"))["release"]

SITE_FILES = (
    frozenset(_RELEASE["siteFiles"])
    | frozenset(_RELEASE["concatenatedSiteFiles"])
    | frozenset(_RELEASE["generatedSiteFiles"])
)
SITE_ASSET_DIRECTORIES = {
    name: (
        frozenset(s.lower() for s in spec.get("suffixes", ())),
        frozenset(spec.get("files", ())),
    )
    for name, spec in _RELEASE.get("siteAssetDirectories", {}).items()
}
PACKAGE_FILES = frozenset(_RELEASE["packageFiles"])
REQUIRED_FILES = (
    frozenset(_RELEASE["runtimeFiles"])
    | frozenset(_RELEASE["rootFiles"])
    | PACKAGE_FILES
    | frozenset(f"public-site/{name}" for name in SITE_FILES)
)
# DEPLOYMENT.json and .release-output may be added next to a finished build.
ROOT_FILES = (
    frozenset(_RELEASE["runtimeFiles"])
    | frozenset(_RELEASE["rootFiles"])
    | {"DEPLOYMENT.json", ".release-output"}
)
TEXT_SUFFIXES = {".cmd", ".command", ".css", ".html", ".js", ".json", ".md", ".ps1", ".py", ".txt"}
PERSONAL_HOME_PATH = re.compile(
    r"/Users/(?!Shared(?:/|\b))[A-Za-z0-9._-]+/"
)
FIXED_LOCAL_HOSTNAME = re.compile(r"\b[A-Za-z0-9-]+\.local(?::\d+)?\b")


def _allowed(relative: Path) -> bool:
    parts = relative.parts
    if relative.as_posix() in PACKAGE_FILES:
        return True
    if len(parts) == 1:
        return relative.name in ROOT_FILES
    if parts[0] == "homr-runtime":
        return True
    if parts[0] == "bin":
        return False
    if parts[0] != "public-site":
        return False
    site_rel = Path(*parts[1:]).as_posix()
    if site_rel in SITE_FILES:
        return True
    if len(parts) == 2:
        return False
    if parts[1] == "chunks":
        return len(parts) == 3 and relative.suffix == ".js"
    if parts[1] == "audio":
        return relative.suffix.lower() in {".m4a", ".md"}
    parent_rel = Path(*parts[1:-1]).as_posix()
    if parent_rel in SITE_ASSET_DIRECTORIES:
        allowed_suffixes, allowed_files = SITE_ASSET_DIRECTORIES[parent_rel]
        return relative.suffix.lower() in allowed_suffixes or relative.name in allowed_files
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
            or label.startswith("public-site/pdfjs/")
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
    if not any(name.startswith("public-site/audio/") and name.endswith(".m4a") for name in present_files):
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
