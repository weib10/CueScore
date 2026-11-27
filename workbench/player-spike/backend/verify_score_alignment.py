#!/usr/bin/env python3
"""Fail fast when a main-part timeline and dense-score background cannot align."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import xml.etree.ElementTree as ET


def local_name(element: ET.Element) -> str:
    return element.tag.rsplit("}", 1)[-1]


def children(element: ET.Element, name: str) -> list[ET.Element]:
    return [child for child in element if local_name(child) == name]


def load_parts(path: Path) -> list[ET.Element]:
    root = ET.parse(path).getroot()
    parts = children(root, "part")
    if not parts:
        raise ValueError(f"{path}: no parts")
    return parts


def verify(main_path: Path, background_path: Path, map_path: Path) -> dict[str, object]:
    main_parts = load_parts(main_path)
    if len(main_parts) != 1:
        raise ValueError(f"main score must contain one part, found {len(main_parts)}")
    main_measures = children(main_parts[0], "measure")
    if not main_measures:
        raise ValueError("main score contains no measures")

    background_parts = load_parts(background_path)
    background_counts = [len(children(part, "measure")) for part in background_parts]
    if any(count != len(main_measures) for count in background_counts):
        raise ValueError(
            f"background measure counts do not match {len(main_measures)}: {background_counts}"
        )
    for part_index, part in enumerate(background_parts, start=1):
        for measure_index, (main_measure, background_measure) in enumerate(
            zip(main_measures, children(part, "measure")),
            start=1,
        ):
            if main_measure.get("number") != background_measure.get("number"):
                raise ValueError(
                    f"part {part_index} measure {measure_index}: labels differ "
                    f"({main_measure.get('number')} != {background_measure.get('number')})"
                )

    measure_map = json.loads(map_path.read_text(encoding="utf-8"))
    raw_rects = measure_map.get("measures", [])
    visible = [index for index, measure in enumerate(main_measures) if index == 0 or "width" in measure.attrib]
    if len(visible) != len(raw_rects):
        raise ValueError(f"visible measures {len(visible)} != mapped rectangles {len(raw_rects)}")

    group_sizes: list[int] = []
    for measure_index, measure in enumerate(main_measures):
        if measure_index == 0 or "width" in measure.attrib:
            group_sizes.append(1)
        elif not group_sizes:
            raise ValueError("hidden measure appears before the first visible measure")
        else:
            group_sizes[-1] += 1

    background_pitches = [
        sum(1 for descendant in part.iter() if local_name(descendant) == "pitch")
        for part in background_parts[1:]
    ]
    if not background_pitches or sum(background_pitches) == 0:
        raise ValueError("background score contains no playable pitched notes")

    return {
        "mainMeasures": len(main_measures),
        "mappedRectangles": len(raw_rects),
        "hiddenMeasures": len(main_measures) - len(raw_rects),
        "multiMeasureGroups": [size for size in group_sizes if size > 1],
        "backgroundParts": len(background_parts) - 1,
        "backgroundPitchedNotes": sum(background_pitches),
        "partMeasureCounts": background_counts,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--main", type=Path, required=True)
    parser.add_argument("--background", type=Path, required=True)
    parser.add_argument("--measure-map", type=Path, required=True)
    arguments = parser.parse_args()
    try:
        report = verify(
            arguments.main.resolve(),
            arguments.background.resolve(),
            arguments.measure_map.resolve(),
        )
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
