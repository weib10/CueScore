#!/usr/bin/env python3
"""Generate deterministic MusicXML sources for the local MS Basic sample bank."""

from pathlib import Path
from xml.sax.saxutils import escape


ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT / "instrument-sample-scores"

TREBLE = ("G", 2)
BASS = ("F", 4)

# (beats in a bar, tempo): a whole note, then a rest up to the bar line.
SHORT = (6, 180)  # 4/3 s of sound every 2 s: background parts
LONG = (5, 30)  # 8 s of sound every 10 s, like clarinet-sprite: the part being practised holds long notes

SPECS = {
    "piccolo": ("Piccolo", 73, "wind.flutes.flute.piccolo", range(60, 101, 4)),
    "flute": ("Flute", 74, "wind.flutes.flute", range(56, 97, 4)),
    "oboe": ("Oboe", 69, "wind.reed.oboe", range(48, 89, 4)),
    "bassoon": ("Bassoon", 71, "wind.reed.bassoon", range(28, 73, 4)),
    "sax": ("Alto Saxophone", 66, "wind.reed.saxophone.alto", range(40, 85, 4)),
    "trumpet": ("Trumpet", 57, "brass.trumpet", range(44, 89, 4)),
    "horn": ("French Horn", 61, "brass.french-horn", range(32, 81, 4)),
    "trombone": ("Trombone", 58, "brass.trombone", range(28, 73, 4)),
    "tuba": ("Tuba", 59, "brass.tuba", range(20, 65, 4)),
    "electric-bass": ("Electric Bass", 34, "pluck.bass.electric", range(24, 65, 4)),
    "electric-guitar": ("Electric Guitar", 28, "pluck.guitar.electric.clean", range(36, 85, 4)),
    "timpani": ("Timpani", 48, "drum.timpani", range(32, 65, 4)),
    "cello": ("Cello", 43, "strings.cello", range(36, 81, 4), BASS, LONG),
}

PITCHES = (("C", 0), ("C", 1), ("D", 0), ("D", 1), ("E", 0), ("F", 0),
           ("F", 1), ("G", 0), ("G", 1), ("A", 0), ("A", 1), ("B", 0))


def pitch_xml(midi: int) -> str:
    step, alter = PITCHES[midi % 12]
    alter_xml = f"<alter>{alter}</alter>" if alter else ""
    accidental = "<accidental>sharp</accidental>" if alter else ""
    return f"<pitch><step>{step}</step>{alter_xml}<octave>{midi // 12 - 1}</octave></pitch>{accidental}"


def score_xml(name: str, program: int, sound: str, notes: range, clef: tuple[str, int] = TREBLE,
              timing: tuple[int, int] = SHORT) -> str:
    beats, tempo = timing
    rest = beats - 4
    rest_type = {1: "quarter", 2: "half"}[rest]
    measures = []
    for index, midi in enumerate(notes, 1):
        attributes = ""
        direction = ""
        if index == 1:
            attributes = f"""<attributes><divisions>1</divisions><key><fifths>0</fifths></key>
        <time><beats>{beats}</beats><beat-type>4</beat-type></time><clef><sign>{clef[0]}</sign><line>{clef[1]}</line></clef></attributes>"""
            direction = f"""<direction placement=\"above\"><direction-type><dynamics><mf/></dynamics></direction-type>
        <sound tempo=\"{tempo}\" dynamics=\"78\"/></direction>"""
        measures.append(f"""<measure number=\"{index}\">{attributes}{direction}
      <note>{pitch_xml(midi)}<duration>4</duration><voice>1</voice><type>whole</type></note>
      <note><rest/><duration>{rest}</duration><voice>1</voice><type>{rest_type}</type></note>
    </measure>""")
    return f"""<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"no\"?>
<!DOCTYPE score-partwise PUBLIC \"-//Recordare//DTD MusicXML 4.0 Partwise//EN\" \"http://www.musicxml.org/dtds/partwise.dtd\">
<score-partwise version=\"4.0\"><work><work-title>{escape(name)} sample sprite</work-title></work>
  <part-list><score-part id=\"P1\"><part-name>{escape(name)}</part-name>
    <score-instrument id=\"P1-I1\"><instrument-name>{escape(name)}</instrument-name><instrument-sound>{escape(sound)}</instrument-sound></score-instrument>
    <midi-instrument id=\"P1-I1\"><midi-channel>1</midi-channel><midi-program>{program}</midi-program><volume>90</volume><pan>0</pan></midi-instrument>
  </score-part></part-list><part id=\"P1\">{' '.join(measures)}</part></score-partwise>
"""


def main() -> None:
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for slug, spec in SPECS.items():
        (OUTPUT / f"{slug}.musicxml").write_text(score_xml(*spec), encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
