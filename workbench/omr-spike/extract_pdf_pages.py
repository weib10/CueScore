#!/usr/bin/env python3
"""Extract an inclusive 1-based page range from a PDF."""

from __future__ import annotations

import argparse
from pathlib import Path

from pypdf import PdfReader, PdfWriter


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--first", type=int, required=True)
    parser.add_argument("--last", type=int, required=True)
    args = parser.parse_args()

    reader = PdfReader(args.input)
    if args.first < 1 or args.last < args.first or args.last > len(reader.pages):
        raise SystemExit(
            f"Invalid range {args.first}-{args.last}; PDF has {len(reader.pages)} pages"
        )

    writer = PdfWriter()
    for page_number in range(args.first - 1, args.last):
        writer.add_page(reader.pages[page_number])

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("wb") as stream:
        writer.write(stream)


if __name__ == "__main__":
    main()
