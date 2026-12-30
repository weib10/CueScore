"""The boxes the player highlights, straight from the bar lines on the page: measure-map.json."""
from __future__ import annotations

from .model import Bar, Score, STEPS


def note_stops(bar: Bar, left: float, top: float, height: float) -> list[dict]:
    """Written quarter offsets, with geometry relative to the displayed bar."""
    width = bar.x1 - left
    if bar.issues or bar.count != 1 or width <= 0 or height <= 0:
        return []
    events = [e for e in bar.events if not e.grace]
    if not any(e.heads for e in events):
        return []
    stops = []
    for beat in sorted({e.onset for e in events}):
        group = [e for e in events if e.onset == beat]
        heads = []
        for event in group:
            for h in event.heads:
                sign = h.sign
                if not sign.head_path:
                    return []
                x0, y0, x1, y1 = sign.box
                heads.append(dict(x=(sign.cx-left)/width, y=(sign.cy-top)/height,
                                  width=(x1-x0)/width, height=(y1-y0)/height, path=sign.head_path,
                                  voice=str(event.voice), duration=float(event.length),
                                  pitch=f"{STEPS[h.diatonic % 7]}{h.diatonic // 7}", alter=h.alter))
        if heads:
            lo = max(h["x"] - h["width"]/2 for h in heads)
            hi = min(h["x"] + h["width"]/2 for h in heads)
            if lo > hi:
                lo, hi = min(h["x"] for h in heads), max(h["x"] for h in heads)
            x = (lo + hi) / 2
        else:
            x = (group[0].x - left) / width
        if not 0 <= x <= 1 or (stops and x <= stops[-1]["x"]):
            return []
        stops.append(dict(beat=float(beat), x=x, heads=heads))
    return stops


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
        stops = note_stops(bar, left, staff.top - margin, rect["height"] * height)
        for _ in range(bar.count):
            measures.append({"pageIndex": staff.page.number - 1, "sequenceIndex": len(measures), "rect": rect})
            if stops:
                measures[-1]["noteStops"] = stops
    systems = []
    for staff in score.staffs:
        page, inner = staff.page, max(0, sum(b.staff is staff for b in score.bars) - 1)
        systems.append({"pageIndex": page.number - 1, "aligned": True, "matchedBarlines": inner, "neededBarlines": inner,
                        "staffBox": {"left": staff.x0 / page.width, "right": staff.x1 / page.width, "top": staff.top / page.height, "bottom": staff.bottom / page.height}})
    return {"schemaVersion": 1, "noteGeometryVersion": 1, "source": "pdf-vector-v1",
            "pages": [{"pageIndex": p.number - 1, "width": round(p.width * 3), "height": round(p.height * 3)} for p in score.pages],
            "systems": systems, "measures": measures}
