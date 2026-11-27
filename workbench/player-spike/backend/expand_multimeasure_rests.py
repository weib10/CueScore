#!/usr/bin/env python3
"""Expand graphically compressed multi-measure rests in an OMR MusicXML part."""

from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path
import xml.etree.ElementTree as ET


def local_name(element: ET.Element) -> str:
    return element.tag.rsplit("}", 1)[-1]


def parse_expansions(values: list[str]) -> dict[int, int]:
    result: dict[int, int] = {}
    for value in values:
        measure_text, separator, count_text = value.partition("=")
        if not separator or not measure_text.isdigit() or not count_text.isdigit():
            raise ValueError(f"invalid --expand value: {value}")
        measure = int(measure_text)
        count = int(count_text)
        if measure < 1 or count < 2:
            raise ValueError(f"invalid --expand value: {value}")
        if measure in result:
            raise ValueError(f"duplicate expansion for measure {measure}")
        result[measure] = count
    return result


def expand(input_path: Path, output_path: Path, expansions: dict[int, int]) -> dict[str, object]:
    tree = ET.parse(input_path)
    root = tree.getroot()
    parts = [child for child in root if local_name(child) == "part"]
    if len(parts) != 1:
        raise ValueError(f"expected one playable part, found {len(parts)}")

    part = parts[0]
    source_measures = [child for child in part if local_name(child) == "measure"]
    if not source_measures:
        raise ValueError("MusicXML contains no measures")
    missing = sorted(set(expansions) - set(range(1, len(source_measures) + 1)))
    if missing:
        raise ValueError(f"expansion measures outside score: {missing}")

    expanded_measures: list[ET.Element] = []
    for one_based_index, source in enumerate(source_measures, start=1):
        count = expansions.get(one_based_index, 1)
        first = copy.deepcopy(source)
        trailing_barlines = [
            child for child in list(first)
            if local_name(child) == "barline" and child.get("location", "right") == "right"
        ]
        if count > 1:
            for barline in trailing_barlines:
                first.remove(barline)
        expanded_measures.append(first)
        for offset in range(1, count):
            hidden = ET.Element("measure")
            if offset == count - 1:
                hidden.extend(copy.deepcopy(barline) for barline in trailing_barlines)
            expanded_measures.append(hidden)

    for child in list(part):
        if local_name(child) == "measure":
            part.remove(child)
    part.extend(expanded_measures)

    first_label = source_measures[0].get("number", "1")
    try:
        first_number = int(first_label)
    except ValueError:
        first_number = 1
    for sequence_index, measure in enumerate(expanded_measures):
        measure.set("number", str(first_number + sequence_index))
        if sequence_index > 0:
            measure.attrib.pop("implicit", None)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    ET.indent(root, space="  ")
    tree.write(output_path, encoding="utf-8", xml_declaration=True)

    return {
        "input": str(input_path),
        "output": str(output_path),
        "sourceMeasures": len(source_measures),
        "expandedMeasures": len(expanded_measures),
        "expansions": {str(key): value for key, value in sorted(expansions.items())},
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--expand", action="append", default=[], metavar="MEASURE=COUNT")
    arguments = parser.parse_args()
    try:
        expansions = parse_expansions(arguments.expand)
        if not expansions:
            parser.error("at least one --expand is required")
        report = expand(arguments.input.resolve(), arguments.output.resolve(), expansions)
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
