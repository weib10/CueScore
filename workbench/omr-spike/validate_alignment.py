#!/usr/bin/env python3
"""Fail closed when a background score cannot align with the Clarinet 3 part."""

from __future__ import annotations

import argparse
import json
from dataclasses import asdict, dataclass
from pathlib import Path
from xml.etree import ElementTree as ET

from analyze_musicxml import children, descendants, local_name, read_musicxml, text_of


@dataclass(frozen=True)
class PartStructure:
    part_id: str
    name: str | None
    measure_count: int
    time_changes: tuple[tuple[int, str], ...]
    repeats: tuple[tuple[int, str], ...]
    endings: tuple[tuple[int, str, str], ...]
    multirests: tuple[tuple[int, int], ...]


def part_structures(path: Path) -> list[PartStructure]:
    root = read_musicxml(path)
    names: dict[str, str | None] = {}
    for score_part in descendants(root, "score-part"):
        names[score_part.attrib.get("id", "?")] = text_of(score_part, "part-name")

    result = []
    for part in children(root, "part"):
        part_id = part.attrib.get("id", "?")
        measures = children(part, "measure")
        times: list[tuple[int, str]] = []
        repeats: list[tuple[int, str]] = []
        endings: list[tuple[int, str, str]] = []
        multirests: list[tuple[int, int]] = []
        for index, measure in enumerate(measures, start=1):
            for time in descendants(measure, "time"):
                beats = text_of(time, "beats") or "?"
                beat_type = text_of(time, "beat-type") or "?"
                times.append((index, f"{beats}/{beat_type}"))
            for repeat in descendants(measure, "repeat"):
                repeats.append((index, repeat.attrib.get("direction", "?")))
            for ending in descendants(measure, "ending"):
                endings.append(
                    (index, ending.attrib.get("number", "?"), ending.attrib.get("type", "?"))
                )
            for multiple_rest in descendants(measure, "multiple-rest"):
                try:
                    count = int(multiple_rest.text or "0")
                except ValueError:
                    count = 0
                multirests.append((index, count))
        result.append(
            PartStructure(
                part_id=part_id,
                name=names.get(part_id),
                measure_count=len(measures),
                time_changes=tuple(times),
                repeats=tuple(repeats),
                endings=tuple(endings),
                multirests=tuple(multirests),
            )
        )
    return result


def compare(reference: PartStructure, candidate: PartStructure) -> list[dict[str, object]]:
    checks = [
        ("measure_count", reference.measure_count, candidate.measure_count),
        ("time_changes", reference.time_changes, candidate.time_changes),
        ("repeats", reference.repeats, candidate.repeats),
        ("endings", reference.endings, candidate.endings),
        ("multirests", reference.multirests, candidate.multirests),
    ]
    return [
        {"code": f"{field.upper()}_MISMATCH", "reference": expected, "candidate": actual}
        for field, expected, actual in checks
        if expected != actual
    ]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("reference", type=Path, help="Authoritative Clarinet 3 MusicXML/MXL")
    parser.add_argument("candidate", type=Path, help="Candidate score or part MusicXML/MXL")
    parser.add_argument("--reference-part", type=int, default=0)
    parser.add_argument("--candidate-part", type=int, default=0)
    args = parser.parse_args()

    references = part_structures(args.reference)
    candidates = part_structures(args.candidate)
    try:
        reference = references[args.reference_part]
        candidate = candidates[args.candidate_part]
    except IndexError:
        report = {"safeToEnableBackground": False, "errors": [{"code": "PART_NOT_FOUND"}]}
        print(json.dumps(report, ensure_ascii=False, indent=2))
        raise SystemExit(2)

    errors = compare(reference, candidate)
    report = {
        "safeToEnableBackground": not errors,
        "reference": asdict(reference),
        "candidate": asdict(candidate),
        "errors": errors,
        "decision": "enable" if not errors else "disable",
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    raise SystemExit(0 if not errors else 1)


if __name__ == "__main__":
    main()
