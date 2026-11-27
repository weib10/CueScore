#!/usr/bin/env python3
"""Create a deterministic, human-authored Gate 2 Clarinet 3 test score."""

from __future__ import annotations

import argparse
from pathlib import Path


PITCHES = {
    55: ("G", 3, 0),
    60: ("C", 4, 0),
    62: ("D", 4, 0),
    64: ("E", 4, 0),
    65: ("F", 4, 0),
    67: ("G", 4, 0),
}

MEASURES = [
    ([64, 64, 65, 67], [1, 1, 1, 1]),
    ([67, 65, 64, 62], [1, 1, 1, 1]),
    ([60, 60, 62, 64], [1, 1, 1, 1]),
    ([64, 62, 62], [1, 1, 2]),
    ([64, 64, 65, 67], [1, 1, 1, 1]),
    ([67, 65, 64, 62], [1, 1, 1, 1]),
    ([60, 60, 62, 64], [1, 1, 1, 1]),
    ([62, 60, 60], [1, 1, 2]),
    ([62, 62, 64, 60], [1, 1, 1, 1]),
    ([62, 64, 65, 64], [1, 1, 1, 1]),
    ([60, 62, 55, 64], [1, 1, 1, 1]),
    ([64, 65, 67, 64], [1, 1, 1, 1]),
    ([60, 62, 55, 64], [1, 1, 1, 1]),
    ([64, 65, 67, 64], [1, 1, 1, 1]),
    ([62, 60, 62, 55], [1, 1, 1, 1]),
    ([64, 62, 60], [1, 1, 2]),
]


def note_xml(midi: int, beats: int) -> str:
    step, octave, alter = PITCHES[midi]
    note_type = "half" if beats == 2 else "quarter"
    alter_xml = f"<alter>{alter}</alter>" if alter else ""
    return f"""
      <note>
        <pitch><step>{step}</step>{alter_xml}<octave>{octave}</octave></pitch>
        <duration>{beats}</duration><voice>1</voice><type>{note_type}</type>
      </note>"""


def measure_xml(number: int, pitches: list[int], durations: list[int]) -> str:
    parts = [f'<measure number="{number}">']
    if number == 1:
        parts.append("""
      <attributes>
        <divisions>1</divisions><key><fifths>0</fifths></key>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
        <transpose><diatonic>-1</diatonic><chromatic>-2</chromatic></transpose>
      </attributes>
      <direction placement="above"><direction-type><metronome>
        <beat-unit>quarter</beat-unit><per-minute>84</per-minute>
      </metronome></direction-type><sound tempo="84"/></direction>
      <barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>""")
    if number in (5, 9, 13):
        parts.append('<print new-system="yes"/>')
    if number in (1, 5, 9, 13):
        rehearsal = chr(ord("A") + (number - 1) // 4)
        parts.append(
            f'<direction placement="above"><direction-type><rehearsal>{rehearsal}</rehearsal></direction-type></direction>'
        )
    parts.extend(note_xml(midi, beats) for midi, beats in zip(pitches, durations))
    if number == 8:
        parts.append('<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>')
    if number == 16:
        parts.append('<barline location="right"><bar-style>light-heavy</bar-style></barline>')
    parts.append("</measure>")
    return "\n".join(parts)


def build_score() -> str:
    measures = "\n".join(
        measure_xml(index, list(pitches), list(durations))
        for index, (pitches, durations) in enumerate(MEASURES, start=1)
    )
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN"
  "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0">
  <work><work-title>播放核心測試曲</work-title></work>
  <identification><creator type="composer">Gate 2 人工確認資料</creator></identification>
  <defaults>
    <scaling><millimeters>7</millimeters><tenths>40</tenths></scaling>
    <page-layout><page-height>1683</page-height><page-width>1190</page-width>
      <page-margins type="both"><left-margin>70</left-margin><right-margin>70</right-margin>
      <top-margin>70</top-margin><bottom-margin>70</bottom-margin></page-margins>
    </page-layout>
    <system-layout><system-distance>150</system-distance></system-layout>
  </defaults>
  <part-list><score-part id="P1"><part-name>Clarinet 3 in B♭</part-name>
    <score-instrument id="P1-I1"><instrument-name>Clarinet</instrument-name></score-instrument>
    <midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>72</midi-program></midi-instrument>
  </score-part></part-list>
  <part id="P1">{measures}</part>
</score-partwise>
"""


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(build_score(), encoding="utf-8")
    print(args.output)


if __name__ == "__main__":
    main()
