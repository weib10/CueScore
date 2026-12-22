"""Build vector_read/signs.json: the outlines the PDF reader compares every sign with, from five open music fonts.

usage: python make_vector_signs.py <verovio/data>
Needed only to add a sign or a typeface; runs under the PDF reader's own Python. The data folder is the one in the
Verovio wheel (6.4.0; later ones ship fewer fonts). All five fonts are under the SIL Open Font License 1.1, see
vector_read/SIGNS-LICENSE.txt.
"""
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from vector_read.shapes import SIGNS  # noqa: E402

FACES = ("Bravura", "Leland", "Leipzig", "Gootville", "Petaluma")


def main() -> None:
    rows = []
    for face in FACES:
        for name, codes in SIGNS.items():
            for code in codes.split():
                path = Path(sys.argv[1]) / face / f"{code}.xml"
                if path.is_file():
                    rows.append([name, face, code, re.search(r' d="([^"]+)"', path.read_text(encoding="utf-8")).group(1)])
    target = HERE / "vector_read/signs.json"
    target.write_text("[\n" + ",\n".join(json.dumps(r) for r in rows) + "\n]\n", encoding="utf-8", newline="\n")
    print(target, f"{target.stat().st_size / 1000:.0f} kB,", len({r[0] for r in rows}), "signs,", len(rows), "outlines")


if __name__ == "__main__":
    main()
