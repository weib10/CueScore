#!/usr/bin/env python3
"""Print a compact structural summary for MusicXML or compressed MXL files."""

from __future__ import annotations

import argparse
import json
import zipfile
from collections import Counter
from pathlib import Path
from xml.etree import ElementTree as ET


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def children(element: ET.Element, name: str):
    return [child for child in element if local_name(child.tag) == name]


def descendants(element: ET.Element, name: str):
    return [child for child in element.iter() if local_name(child.tag) == name]


def read_musicxml(path: Path) -> ET.Element:
    if path.suffix.lower() == ".mxl":
        with zipfile.ZipFile(path) as archive:
            candidates = [
                name
                for name in archive.namelist()
                if name.lower().endswith((".xml", ".musicxml"))
                and not name.startswith("META-INF/")
            ]
            if not candidates:
                raise ValueError(f"No MusicXML document in {path}")
            return ET.fromstring(archive.read(candidates[0]))
    return ET.parse(path).getroot()


def text_of(element: ET.Element, name: str) -> str | None:
    found = next(iter(children(element, name)), None)
    return found.text if found is not None else None


def summarize(path: Path) -> dict:
    root = read_musicxml(path)
    part_names = {}
    for score_part in descendants(root, "score-part"):
        part_names[score_part.attrib.get("id", "?")] = text_of(score_part, "part-name")

    parts = []
    global_counts = Counter()
    signatures = {"keys": Counter(), "times": Counter(), "tempos": Counter()}
    multirests = []

    for part in children(root, "part"):
        measures = children(part, "measure")
        counts = Counter()
        for measure in measures:
            counts["notes"] += len(descendants(measure, "note"))
            counts["rests"] += sum(1 for note in descendants(measure, "note") if descendants(note, "rest"))
            counts["chords"] += sum(1 for note in descendants(measure, "note") if descendants(note, "chord"))
            counts["repeats"] += len(descendants(measure, "repeat"))
            counts["endings"] += len(descendants(measure, "ending"))
            counts["sound_tempos"] += sum(
                1 for sound in descendants(measure, "sound") if "tempo" in sound.attrib
            )
            for multiple_rest in descendants(measure, "multiple-rest"):
                multirests.append(
                    {
                        "part": part.attrib.get("id", "?"),
                        "measure": measure.attrib.get("number", "?"),
                        "count": multiple_rest.text,
                    }
                )
            for fifths in descendants(measure, "fifths"):
                signatures["keys"][fifths.text or ""] += 1
            for time in descendants(measure, "time"):
                beats = text_of(time, "beats") or "?"
                beat_type = text_of(time, "beat-type") or "?"
                signatures["times"][f"{beats}/{beat_type}"] += 1
            for sound in descendants(measure, "sound"):
                if tempo := sound.attrib.get("tempo"):
                    signatures["tempos"][tempo] += 1

        global_counts.update(counts)
        parts.append(
            {
                "id": part.attrib.get("id", "?"),
                "name": part_names.get(part.attrib.get("id", "?")),
                "measures": len(measures),
                **counts,
            }
        )

    return {
        "file": str(path),
        "parts": parts,
        "totals": dict(global_counts),
        "signatures": {name: dict(values) for name, values in signatures.items()},
        "multiple_rests": multirests,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("files", nargs="+", type=Path)
    args = parser.parse_args()
    for file in args.files:
        print(json.dumps(summarize(file), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
