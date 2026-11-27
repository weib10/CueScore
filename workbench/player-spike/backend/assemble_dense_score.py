#!/usr/bin/env python3
"""Assemble page-sized dense-score OMR exports into one playable MusicXML."""

from __future__ import annotations

import argparse
import copy
import json
import statistics
import zipfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
import xml.etree.ElementTree as ET


@dataclass(frozen=True)
class PartSpec:
    name: str
    midi_program: int
    chromatic: int = 0
    octave_change: int = 0
    exclude: bool = False


@dataclass(frozen=True)
class Preset:
    first_page: int
    last_page: int
    groups: dict[str, tuple[PartSpec, ...]]


PRESETS = {
    "japanese": Preset(
        first_page=2,
        last_page=31,
        groups={
            "woodwinds": (
                PartSpec("Piccolo", 73, octave_change=1),
                PartSpec("Flutes", 74),
                PartSpec("Oboe", 69),
                PartSpec("Bassoon", 71),
            ),
            "clarinets": (
                PartSpec("E-flat Clarinet", 72, chromatic=3),
                PartSpec("1st Clarinet in B-flat", 72, chromatic=-2),
                PartSpec("2nd Clarinet in B-flat", 72, chromatic=-2),
                PartSpec("3rd Clarinet in B-flat", 72, chromatic=-2, exclude=True),
            ),
            "brass": (
                PartSpec("1st Trumpet in B-flat", 57, chromatic=-2),
                PartSpec("2nd Trumpet in B-flat", 57, chromatic=-2),
                PartSpec("3rd Trumpet in B-flat", 57, chromatic=-2),
                PartSpec("1st and 2nd Horns in F", 61, chromatic=-7),
            ),
            "rhythm": (
                PartSpec("Euphonium", 59),
                PartSpec("Tuba", 59),
                PartSpec("Electric Bass", 34, octave_change=-1),
                PartSpec("Electric Guitar", 28, octave_change=-1),
            ),
        },
    ),
    "mayday": Preset(
        first_page=3,
        last_page=39,
        groups={
            "woodwinds": (
                PartSpec("Piccolo", 73, octave_change=1),
                PartSpec("1st Flute", 74),
                PartSpec("2nd Flute", 74),
                PartSpec("Oboe", 69),
            ),
            "clarinets": (
                PartSpec("E-flat Clarinet", 72, chromatic=3),
                PartSpec("1st Clarinet in B-flat", 72, chromatic=-2),
                PartSpec("2nd Clarinet in B-flat", 72, chromatic=-2),
                PartSpec("3rd Clarinet in B-flat", 72, chromatic=-2, exclude=True),
            ),
            "brass": (
                PartSpec("1st Trumpet in B-flat", 57, chromatic=-2),
                PartSpec("2nd Trumpet in B-flat", 57, chromatic=-2),
                PartSpec("3rd Trumpet in B-flat", 57, chromatic=-2),
                PartSpec("1st Horn in F", 61, chromatic=-7),
            ),
            "low": (
                PartSpec("Bass Trombone", 58),
                PartSpec("Euphonium", 59),
                PartSpec("Tuba", 59),
                PartSpec("Timpani", 48),
            ),
        },
    ),
}


def local_name(element: ET.Element) -> str:
    return element.tag.rsplit("}", 1)[-1]


def direct_children(element: ET.Element, name: str) -> list[ET.Element]:
    return [child for child in element if local_name(child) == name]


def load_xml(path: Path) -> ET.Element:
    if path.suffix.lower() != ".mxl":
        return ET.parse(path).getroot()
    with zipfile.ZipFile(path) as archive:
        candidates = [
            name for name in archive.namelist()
            if name.lower().endswith((".xml", ".musicxml"))
            and not name.startswith("META-INF/")
        ]
        if not candidates:
            raise ValueError(f"{path}: MXL contains no MusicXML")
        return ET.fromstring(archive.read(candidates[0]))


def main_part(main_path: Path) -> tuple[ET.Element, list[ET.Element]]:
    root = load_xml(main_path)
    parts = direct_children(root, "part")
    if not parts:
        raise ValueError("main MusicXML contains no part")
    measures = direct_children(parts[0], "measure")
    if not measures:
        raise ValueError("main MusicXML contains no measures")
    return parts[0], measures


def load_page_parts(page_dir: Path, expected_parts: int) -> list[list[ET.Element]] | None:
    overrides = sorted(page_dir.glob("override-*.mxl"))
    exports = overrides or sorted(page_dir.glob("*.mxl"))
    if not exports:
        return None
    parsed_exports: list[tuple[Path, list[ET.Element]]] = []
    for export in exports:
        root = load_xml(export)
        parts = direct_children(root, "part")
        parsed_exports.append((export, parts))

    # Audiveris can export true horizontal continuations as several movements,
    # each containing the same four instruments. Append those by instrument.
    if all(len(parts) == expected_parts for _, parts in parsed_exports):
        result: list[list[ET.Element]] = [[] for _ in range(expected_parts)]
        for _, parts in parsed_exports:
            for index, part in enumerate(parts):
                result[index].extend(copy.deepcopy(direct_children(part, "measure")))
        return result

    # On a dense crop it also occasionally splits the connected four-staff
    # system vertically (for example 1 staff + 3 staves). Movement order follows
    # top-to-bottom score order, so join the part lists rather than discarding the
    # whole page.
    flattened_parts = [part for _, parts in parsed_exports for part in parts]
    if len(flattened_parts) == expected_parts:
        return [copy.deepcopy(direct_children(part, "measure")) for part in flattened_parts]

    details = ", ".join(f"{path.name}:{len(parts)}" for path, parts in parsed_exports)
    raise ValueError(f"{page_dir}: expected {expected_parts} parts, found {details}")


def measure_count(parts: list[list[ET.Element]] | None) -> int | None:
    if parts is None:
        return None
    counts = [len(measures) for measures in parts]
    if not counts:
        return None
    return int(statistics.median_low(counts))


def select_page_count(counts: list[int]) -> int:
    frequencies = Counter(counts)
    best_frequency = max(frequencies.values())
    return max(count for count, frequency in frequencies.items() if frequency == best_frequency)


def align_page_counts(
    count_matrix: dict[int, dict[str, int | None]],
    target: int,
    fixed_counts: dict[int, int] | None = None,
) -> dict[int, int]:
    """Choose per-page counts that best fit all groups and exactly match the main part."""
    states: dict[int, tuple[float, list[int]]] = {0: (0.0, [])}
    ordered_pages = sorted(count_matrix)
    for page in ordered_pages:
        observed = [
            value for value in count_matrix[page].values()
            if value is not None and value > 0
        ]
        if not observed:
            raise ValueError(f"page {page}: no usable group export")
        frequencies = Counter(observed)
        fixed = (fixed_counts or {}).get(page)
        lower = fixed if fixed is not None else max(1, min(observed) - 1)
        upper = fixed if fixed is not None else min(16, max(observed) + 1)
        next_states: dict[int, tuple[float, list[int]]] = {}
        for running_total, (running_score, chosen) in states.items():
            for count in range(lower, upper + 1):
                next_total = running_total + count
                if next_total > target:
                    continue
                frequency = frequencies.get(count, 0)
                distance = min(abs(count - value) for value in observed)
                score = running_score
                score += frequency * 100
                score -= distance * 35
                if not frequency:
                    score -= 80
                # Missing barlines are more common than invented barlines, so
                # prefer the higher observation only when support is otherwise tied.
                score += count * 0.25
                if count == max(observed):
                    score += 1.5
                previous = next_states.get(next_total)
                candidate = (score, [*chosen, count])
                if previous is None or candidate[0] > previous[0]:
                    next_states[next_total] = candidate
        states = next_states
    if target not in states:
        raise ValueError(f"cannot align conductor page counts to {target} main measures")
    return dict(zip(ordered_pages, states[target][1]))


def empty_measure() -> ET.Element:
    return ET.Element("measure")


def normalize_page(measures: list[ET.Element] | None, count: int) -> list[ET.Element]:
    normalized = [copy.deepcopy(measure) for measure in (measures or [])[:count]]
    normalized.extend(empty_measure() for _ in range(count - len(normalized)))
    return normalized


def ensure_transpose(measures: list[ET.Element], spec: PartSpec) -> None:
    if not measures:
        return
    first = measures[0]
    attributes = next((child for child in first if local_name(child) == "attributes"), None)
    if attributes is None:
        attributes = ET.Element("attributes")
        first.insert(0, attributes)
    for child in list(attributes):
        if local_name(child) == "transpose":
            attributes.remove(child)
    if spec.chromatic or spec.octave_change:
        transpose = ET.SubElement(attributes, "transpose")
        ET.SubElement(transpose, "chromatic").text = str(spec.chromatic)
        if spec.octave_change:
            ET.SubElement(transpose, "octave-change").text = str(spec.octave_change)


def score_part(part_id: str, name: str, midi_program: int, midi_channel: int) -> ET.Element:
    item = ET.Element("score-part", {"id": part_id})
    ET.SubElement(item, "part-name").text = name
    instrument_id = f"{part_id}-I1"
    instrument = ET.SubElement(item, "score-instrument", {"id": instrument_id})
    ET.SubElement(instrument, "instrument-name").text = name
    midi = ET.SubElement(item, "midi-instrument", {"id": instrument_id})
    ET.SubElement(midi, "midi-channel").text = str(midi_channel)
    ET.SubElement(midi, "midi-program").text = str(midi_program)
    return item


def renumber(measures: list[ET.Element], main_measures: list[ET.Element]) -> None:
    for index, measure in enumerate(measures):
        source = main_measures[index]
        measure.set("number", source.get("number", str(index + 1)))
        if source.get("implicit") == "yes":
            measure.set("implicit", "yes")
        else:
            measure.attrib.pop("implicit", None)


def parse_group_arguments(values: list[str]) -> dict[str, Path]:
    result: dict[str, Path] = {}
    for value in values:
        name, separator, raw_path = value.partition("=")
        if not separator or not name or not raw_path:
            raise ValueError(f"invalid --group value: {value}")
        result[name] = Path(raw_path).resolve()
    return result


def assemble(
    preset_name: str,
    main_path: Path,
    output_path: Path,
    roots: dict[str, Path],
    fixed_counts: dict[int, int] | None = None,
) -> dict[str, object]:
    preset = PRESETS[preset_name]
    main_source_part, main_measures = main_part(main_path)
    pages = range(preset.first_page, preset.last_page + 1)
    loaded: dict[str, dict[int, list[list[ET.Element]] | None]] = {}
    warnings: list[str] = []

    for group_name, root in roots.items():
        specs = preset.groups.get(group_name)
        if specs is None:
            raise ValueError(f"group {group_name!r} is not in preset {preset_name!r}")
        loaded[group_name] = {}
        for page in pages:
            try:
                loaded[group_name][page] = load_page_parts(root / "pages" / f"page-{page}", len(specs))
            except ValueError as error:
                warnings.append(str(error))
                loaded[group_name][page] = None

    count_matrix: dict[int, dict[str, int | None]] = {}
    for page in pages:
        by_group = {
            name: measure_count(group_pages[page])
            for name, group_pages in loaded.items()
        }
        available = [count for count in by_group.values() if count is not None and count > 0]
        if not available:
            raise ValueError(f"page {page}: no usable group export")
        count_matrix[page] = by_group
    target = len(main_measures)
    page_counts = align_page_counts(count_matrix, target, fixed_counts)
    for page, selected in page_counts.items():
        observed = [value for value in count_matrix[page].values() if value is not None]
        if selected not in observed:
            warnings.append(f"page {page}: inferred {selected} measures from neighbouring group counts")

    root = ET.Element("score-partwise", {"version": "4.0"})
    work = ET.SubElement(root, "work")
    ET.SubElement(work, "work-title").text = "Dense-score ensemble accompaniment"
    identification = ET.SubElement(root, "identification")
    encoding = ET.SubElement(identification, "encoding")
    ET.SubElement(encoding, "software").text = "Clarinet Practice Room dense-score assembler"
    part_list = ET.SubElement(root, "part-list")

    part_id_index = 1
    channels = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16]

    clarinet_id = f"P{part_id_index}"
    part_list.append(score_part(clarinet_id, "3rd Clarinet in B-flat", 72, channels[0]))
    clarinet = copy.deepcopy(main_source_part)
    clarinet.set("id", clarinet_id)
    root.append(clarinet)
    part_id_index += 1

    assembled_names: list[str] = []
    for group_name, group_root in roots.items():
        del group_root
        specs = preset.groups[group_name]
        for source_index, spec in enumerate(specs):
            if spec.exclude:
                continue
            measures: list[ET.Element] = []
            for page in pages:
                page_parts = loaded[group_name][page]
                source = page_parts[source_index] if page_parts is not None else None
                measures.extend(normalize_page(source, page_counts[page]))
            renumber(measures, main_measures)
            ensure_transpose(measures, spec)

            part_id = f"P{part_id_index}"
            channel = channels[(part_id_index - 1) % len(channels)]
            part_list.append(score_part(part_id, spec.name, spec.midi_program, channel))
            part = ET.Element("part", {"id": part_id})
            part.extend(measures)
            root.append(part)
            assembled_names.append(spec.name)
            part_id_index += 1

    output_path.parent.mkdir(parents=True, exist_ok=True)
    ET.indent(root, space="  ")
    ET.ElementTree(root).write(output_path, encoding="utf-8", xml_declaration=True)

    summary = {
        "output": str(output_path),
        "mainMeasures": target,
        "parts": 1 + len(assembled_names),
        "backgroundParts": assembled_names,
        "clarinetPartId": clarinet_id,
        "pageCounts": {str(page): page_counts[page] for page in pages},
        "sourceCounts": {
            str(page): count_matrix[page] for page in pages
        },
        "warnings": warnings,
    }
    return summary


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--preset", choices=sorted(PRESETS), required=True)
    parser.add_argument("--main", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--group", action="append", default=[], metavar="NAME=PATH")
    parser.add_argument("--page-count", action="append", default=[], metavar="PAGE=COUNT")
    arguments = parser.parse_args()
    roots = parse_group_arguments(arguments.group)
    if not roots:
        parser.error("at least one --group is required")
    fixed_counts: dict[int, int] = {}
    for value in arguments.page_count:
        page_text, separator, count_text = value.partition("=")
        if not separator or not page_text.isdigit() or not count_text.isdigit():
            parser.error(f"invalid --page-count value: {value}")
        fixed_counts[int(page_text)] = int(count_text)
    summary = assemble(
        arguments.preset,
        arguments.main.resolve(),
        arguments.output.resolve(),
        roots,
        fixed_counts,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
