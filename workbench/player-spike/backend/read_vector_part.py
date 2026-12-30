#!/usr/bin/env python3
"""Read one part whose PDF is drawn, for server.py. Runs under a Python of its own that has PyMuPDF and fontTools.

usage: read_vector_part.py <part.pdf> <folder> [--title=T] [--part-name=N]

The last line printed is JSON. "kind" says what the PDF is: vector, scan, score (several staves sound together) or
unclear (drawn, but too much of it is not understood). Only a vector part is written, as part.musicxml and
measure-map.json in the folder; "doubtful" lists its bars where the page did not agree with itself.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from vector_read.boxes import measure_map
from vector_read.mxl import Writer
from vector_read.read import read


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--title", default="")
    parser.add_argument("--part-name", default="")
    parser.add_argument("--map-only", action="store_true")
    args = parser.parse_args()
    score = read(args.pdf)
    if score.kind == "vector":
        if not args.map_only:
            Writer(score).write(args.folder / "part.musicxml", args.title, args.part_name)
        (args.folder / "measure-map.json").write_text(json.dumps(measure_map(score)), encoding="utf-8")
    print(json.dumps({
        "kind": score.kind,
        "bars": sum(bar.count for bar in score.bars),
        "doubtful": [{"bar": bar.number, "why": list(dict.fromkeys(bar.issues))} for bar in score.doubtful],
        "issues": score.issues,
    }))


if __name__ == "__main__":
    main()
