"""The boxes the player highlights, straight from the bar lines on the page: measure-map.json."""
from __future__ import annotations

from .model import Score


def measure_map(score: Score) -> dict:
    measures = []
    for bar in score.bars:
        staff = bar.staff
        width, height, margin, left = staff.page.width, staff.page.height, 0.72 * (staff.bottom - staff.top), bar.x0
        if bar.first_on_line:  # the box starts where the music starts, after clef, key and time signature
            first = min([e.left for e in bar.events] + ([bar.rest[0]] if bar.rest else []) + [bar.x1])
            header = [s.box[2] for s in staff.page.signs if s.used in ("clef", "key", "time") and staff.off(s.cy) < 3 and s.box[0] < bar.x1 and s.box[2] < first]
            left = max(header) + 0.6 * staff.ss if header else staff.x0
        rect = {"x": left / width, "y": (staff.top - margin) / height, "width": (bar.x1 - left) / width, "height": (staff.bottom - staff.top + 2 * margin) / height}
        for _ in range(bar.count):
            measures.append({"pageIndex": staff.page.number - 1, "sequenceIndex": len(measures), "rect": rect})
    systems = []
    for staff in score.staffs:
        page, inner = staff.page, max(0, sum(b.staff is staff for b in score.bars) - 1)
        systems.append({"pageIndex": page.number - 1, "aligned": True, "matchedBarlines": inner, "neededBarlines": inner,
                        "staffBox": {"left": staff.x0 / page.width, "right": staff.x1 / page.width, "top": staff.top / page.height, "bottom": staff.bottom / page.height}})
    return {"schemaVersion": 1, "source": "pdf-vector-v1",
            "pages": [{"pageIndex": p.number - 1, "width": round(p.width * 3), "height": round(p.height * 3)} for p in score.pages],
            "systems": systems, "measures": measures}
