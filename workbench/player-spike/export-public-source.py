#!/usr/bin/env python3
"""Export the current safe source files without copying private Git history."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from verify_public_source import allowed_source_path, source_violations


PROJECT_ROOT = Path(__file__).resolve().parents[2]


def filesystem_visible_files() -> list[Path]:
    """List allowlisted files when building from an archive without Git."""

    skipped_directories = {
        ".git",
        ".next",
        ".wrangler",
        "__pycache__",
        "build",
        "dist",
        "node_modules",
        "portable-dist",
        "release-dist",
    }
    result: list[Path] = []
    for directory, child_directories, filenames in os.walk(PROJECT_ROOT, followlinks=False):
        child_directories[:] = [
            name for name in child_directories
            if name not in skipped_directories and not name.startswith(".release-build-")
        ]
        current = Path(directory)
        for filename in filenames:
            relative = (current / filename).relative_to(PROJECT_ROOT)
            if allowed_source_path(relative):
                result.append(relative)
    return result


def public_source_files() -> list[Path]:
    """List safe candidates from Git, or from an already-exported snapshot."""

    if not (PROJECT_ROOT / ".git").is_dir():
        return filesystem_visible_files()

    completed = subprocess.run(
        [
            "git",
            "-C",
            str(PROJECT_ROOT),
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        check=True,
        capture_output=True,
    )
    return [
        Path(value.decode("utf-8"))
        for value in completed.stdout.split(b"\0")
        if value
    ]


def export_source(output: Path) -> None:
    output = output.expanduser().resolve()
    if output.exists():
        raise ValueError(f"refusing to overwrite existing path: {output}")
    if output == PROJECT_ROOT or PROJECT_ROOT in output.parents:
        raise ValueError("the public snapshot must be outside the private working tree")
    if not output.parent.is_dir():
        raise ValueError(f"output parent does not exist: {output.parent}")

    staging = Path(tempfile.mkdtemp(prefix=f".{output.name}.staging-", dir=output.parent))
    try:
        for relative in public_source_files():
            source = PROJECT_ROOT / relative
            if not source.exists():
                continue
            if not allowed_source_path(relative):
                continue
            if source.is_symlink():
                raise ValueError(f"refusing to export symbolic link: {relative.as_posix()}")
            destination = staging / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, destination)

        violations = source_violations(staging)
        if violations:
            raise ValueError("unsafe public source:\n" + "\n".join(violations))
        staging.rename(output)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new, non-existing directory outside this repository")
    args = parser.parse_args()
    try:
        export_source(args.output)
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        print(error)
        return 1
    print(f"無私人 Git 歷史的公開原始碼已就緒：{args.output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
