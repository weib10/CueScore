"""The second half of reading: what needs more than one line of music, and the checks.

When each note sounds (one or two voices), ties and slurs, pitches, bar numbers, repeats and jumps; then everything the
page itself lets us verify.
"""
from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import replace
from fractions import Fraction as F
from itertools import combinations, product

from .model import ALTER, FLATS, REACH, SHARPS, STEPS, Bar, Event, Head, Score, Sign, Words, ledger_lines, nearest
from .prims import SLOWING


GAP = "a voice with a gap"
NEAR = 5.5  # staff spaces: a text this close to a staff is part of the music; further away stand titles and page numbers, too
TEMPO_WORDS = re.compile(SLOWING.pattern + r"|\btempo\b|\bmosso\b", re.I)  # these two count wherever they stand
LOUDNESS_WORDS = re.compile(r"\b(?:de)?cresc(?:endo|\b)|\bdim(?:in|\b)", re.I)


def finish(score: Score, lines) -> None:
    before = None
    for reader, bars in lines:
        for bar in bars:
            settle(bar, reader.ss, before)
            before = bar
    number_bars(score)
    ties_and_slurs(score, lines)
    voices(score)
    pitches(score)
    jumps(score, lines)
    hairpins(lines)
    check(score, lines)
    rehearsal_letters(score, lines)
    instructions(score, lines)


# ---------------------------------------------------------------- when each note sounds

def columns(events: list[Event], ss: float, side_by_side: bool = True, apart: float = 0.5) -> list[list[Event]]:
    """Events that start together stand above each other; two neighbouring notes stand side by side."""
    cols: list[list[Event]] = []
    for e in sorted(events, key=lambda e: e.left):
        home = None
        for col in cols[-2:]:
            for o in col:
                level = abs(e.left - o.left) < 0.45 * ss or abs(e.x - o.x) < 0.45 * ss
                close = 0.35 if e.small and not o.small else apart  # an ornament keeps more distance from the note before it
                beside = side_by_side and e.kind == o.kind == "note" and (e.up != o.up or e.up is None) and -1.3 * ss < e.left - o.right < close * ss \
                    and (any(abs(p.pos - q.pos) <= 1 for p in e.heads for q in o.heads) or crossed(e, o) or crossed(o, e) or apart > 0.5)
                if level or beside:
                    home = col
        if home is None:
            cols.append([e])
        else:
            home.append(e)
    return cols


def crossed(a: Event, b: Event) -> bool:
    """The stem of a runs into the heads of b, of another voice or without a stem: the heads have to step aside."""
    low, high = (min(h.pos for h in b.heads), max(h.pos for h in b.heads))
    return a.up is True and b.up is not True and min(h.pos for h in a.heads) < high or a.up is False and b.up is None and max(h.pos for h in a.heads) > low


def place(cols: list[list[Event]], whole: F | None) -> tuple[int, list[F]] | None:
    """The start of every column. A new note starts when some earlier one ends; the bar must come out full.

    Of all ways to do that, the one where the fewest notes end with nothing following them. None if there is none.
    """
    best: tuple[int, list[F]] | None = None
    budget = [4000]

    def go(k: int, now: F, ends: frozenset, loose: int, starts: list[F]) -> None:
        nonlocal best
        budget[0] -= 1
        if budget[0] < 0 or (best is not None and loose >= best[0]) or (whole is not None and any(e > whole for e in ends)):
            return
        if k == len(cols):
            rest = [e for e in ends if e > now]
            last = max(rest, default=now)
            if whole is None or last == whole:
                total = loose + sum(1 for e in rest if e != last)
                if best is None or total < best[0]:
                    best = (total, list(starts))
            return
        for t in sorted(e for e in ends if e > now) if k else [F(0)]:
            skipped = sum(1 for e in ends if now < e < t)
            go(k + 1, t, frozenset({e for e in ends if e > t} | {t + e.length for e in cols[k]}), loose + skipped, starts + [t])

    go(0, F(-1), frozenset(), 0, [])
    return best


def settle(bar: Bar, ss: float, before: Bar | None = None) -> None:
    if bar.simile and before is not None:
        bar.events = [copy_of(e, bar) for e in before.events if not e.grace]
        bar.issues += [] if before.count == 1 and before.events else ["repeats a bar that is not there"]
        bar.notes.append("repeats the bar before")
        return
    events = bar.events
    if not events:
        return
    if len(events) == 1 and events[0].kind == "rest" and events[0].base == 4:
        events[0].whole_bar = True
        return
    resting = [e for e in events if e.kind == "rest" and e.base == 4]
    others = [e for e in events if e not in resting]
    if resting and not others:  # both voices rest
        for e in resting:
            e.whole_bar = True
        return
    if resting:  # in a long bar it may be four real beats; else it is the other voice resting for the whole bar
        alone = place(columns(others, ss), bar.nominal)
        counted = bar.nominal > 4 and place(columns([e for e in events if not e.small], ss), bar.nominal)
        aside = all(min(abs(e.left - o.left), abs(e.x - o.x)) > 0.45 * ss for e in resting for o in others)
        if alone or not counted and (bar.nominal != 4 or aside):
            for e in resting:
                e.whole_bar = True
            if len(resting) > 1 and abs(resting[0].y - resting[-1].y) < ss:
                bar.issues.append("two whole rests side by side with notes")
    timed = [e for e in events if not e.whole_bar]
    small = [e for e in timed if e.small and e.kind == "note"]
    normal = [e for e in timed if e not in small]

    def fits(chosen: list[Event], apart: float = 0.5) -> bool:
        for side_by_side in (False, True):  # crowded single notes can stand as close as a two-voice pair
            cols = columns(chosen, ss, side_by_side, apart)
            found = place(cols, bar.nominal)
            if found:
                break
        if found:
            for col, t in zip(cols, found[1]):
                for e in col:
                    e.onset = t
            if found[0]:
                bar.notes.append(GAP)
        return bool(found)

    for own in ([e for e in normal if not e.small], normal):  # a cue may bring its own small rests
        if small and any(e.kind == "note" for e in own) and fits(own):  # this part is complete without the small notes
            add_small(bar, own, [e for e in timed if e not in own], fits, ss)
            return
    for e in small:
        e.cue = True
    if fits(timed) and GAP not in bar.notes:
        return
    shared = [e for e in timed if e.shared_dots]
    if shared:
        for e in shared:
            e.dots += e.shared_dots
        gaps = bar.notes.count(GAP)
        if fits(timed) and bar.notes.count(GAP) == gaps:
            bar.notes = [n for n in bar.notes if n != GAP]
            return
        for e in shared:
            e.dots -= e.shared_dots
    if GAP in bar.notes:
        fits(timed)
        bar.notes = [n for n in bar.notes if n != GAP]
        bar.issues.append("a voice ends early and nothing says it rests")
        return
    if hidden_triplets(bar, timed, fits):
        return
    for count, run in bar.tuplets:  # five may stand for three or for six, too
        for other in {2: (3,), 3: (4,), 4: (3, 6), 5: (3, 6), 6: (8,), 7: (6, 8), 9: (6,)}.get(count, ()):
            kept = run[0].tuplet
            for e in run:
                e.tuplet = (count, other)
            if fits(timed):
                return
            for e in run:
                e.tuplet = kept
    pairs = [[a, b] for a, b in combinations([e for e in timed if e.dots], 2) if any(h.sign is k.sign for h in a.heads for k in b.heads)]
    for pair in pairs:  # first try the voice that goes on with the next note
        goes_on = next((o.up for o in sorted(timed, key=lambda o: o.x) if o.x > pair[0].x + ss), None)
        pair.sort(key=lambda e: e.up != goes_on)
    for wrong in product(*pairs):  # two voices on one head: its dot may be meant for one of them only
        kept = [e.dots for e in wrong]
        for e in wrong:
            e.dots = 0
        if wrong and fits(timed) and GAP not in bar.notes:
            return
        for e, dots in zip(wrong, kept):
            e.dots = dots
    if fits(timed, apart=1.5) and GAP not in bar.notes:
        bar.notes.append("two voices set far apart")
        return
    bar.notes = [n for n in bar.notes if n != GAP]
    for e in small:  # neither way adds up: read them as played, and say so below
        e.cue = not any(o.kind == "note" for o in normal)
    cols = columns(timed, ss)
    found = place(cols, None)
    if found:
        for col, t in zip(cols, found[1]):
            for e in col:
                e.onset = t


def add_small(bar: Bar, own: list[Event], others: list[Event], fits, ss: float) -> None:
    """Ornaments or a cue, in a bar that is complete without them. An ornament has no time of its own and stands before its note;
    what fills the time next to this part, or stands right over it, is what someone else plays. The player sounds only ornaments."""
    gap, starts = GAP in bar.notes, [e.onset for e in own]
    bar.notes = [n for n in bar.notes if n != GAP]
    in_time = fits(own + others) and [e.onset for e in own] == starts and (gap or GAP not in bar.notes)
    if not in_time:
        fits(own)
    bar.notes = [n for n in bar.notes if n != GAP]
    if gap:
        bar.issues.append("a voice ends early and nothing says it rests")
    cue = in_time or any(e.kind == "rest" or e.base >= 2 or any(abs(o.x - e.x) < 0.8 * ss for o in own) for e in others)
    for e in others:
        e.cue = cue or e.stem is None  # a small head without a stem only names the other note of a trill
        e.grace = not e.cue
        if e.grace:
            e.onset = min((o.onset for o in own if o.x > e.x), default=bar.nominal)
        elif not in_time:
            e.onset = min(own, key=lambda o: abs(o.x - e.x)).onset


def copy_of(e: Event, bar: Bar) -> Event:
    new = replace(e, bar=bar, slurs=[], tuplet_edge=list(e.tuplet_edge), marks=list(e.marks))
    new.heads = [replace(h, tie_start=False, tie_stop=False, tied_from=None) for h in e.heads]
    return new


def hidden_triplets(bar: Bar, events: list[Event], fits) -> bool:
    """Later triplets of a passage are often printed without their 3. Only accepted when it makes the bar add up."""
    groups: list[list[Event]] = []
    for e in events:
        if groups and e.beams and any(b is c for b in e.beams for c in groups[-1][-1].beams):
            groups[-1].append(e)
        else:
            groups.append([e])
    able = [g for g in groups if len(g) % 3 == 0 and not any(e.tuplet for e in g) and len({e.written for e in g}) == 1]
    for size in range(1, min(len(able), 6) + 1):
        for chosen in combinations(able, size):
            for g in chosen:
                for e in g:
                    e.tuplet = (3, 2)
            if fits(events):
                for g in chosen:
                    for k in range(0, len(g), 3):
                        g[k].tuplet_edge.append("start")
                        g[k + 2].tuplet_edge.append("stop")
                bar.notes.append("triplet without a number")
                return True
            for g in chosen:
                for e in g:
                    e.tuplet = None
    return False


def number_bars(score: Score) -> None:
    number, begin = 1, F(0)
    for k, bar in enumerate(score.bars):
        short = bar.count == 1 and bar.events and bar.sounding < bar.nominal
        if short and k == 0:
            bar.implicit, number = True, 0  # an upbeat
        elif short and k == len(score.bars) - 1 and score.bars[0].implicit:
            bar.implicit = True  # the last bar gives back what the upbeat took
        elif short and score.bars[k - 1].right:
            # a new section may start with a short bar; believed when it holds only rests, or completes the bar before
            before = score.bars[k - 1]
            completes = before.count == 1 and before.sounding + bar.sounding == bar.nominal
            if completes or all(e.kind == "rest" for e in bar.events):
                bar.implicit = True
                bar.notes.append("short bar at the start of a section")
                if completes:
                    before.implicit = True
        bar.number = number
        number += bar.count
    for bar in score.bars:
        bar.begin = begin
        begin += bar.sounding if bar.implicit else max(bar.nominal, bar.sounding) * bar.count


# ---------------------------------------------------------------- ties and slurs

def offsets(c, tip: int, h: Head, ss: float) -> tuple[float, float]:
    """How far a curve's tip lies from the middle of a head: towards the inside of the curve, and up or down."""
    x, y = (c.left, c.right)[tip]
    return ((x - h.sign.cx) if tip == 0 else (h.sign.cx - x)) / ss, abs(y - h.sign.y) / ss


def leaves(c, h: Head, ss: float) -> bool:
    dx, dy = offsets(c, 0, h, ss)
    return -0.2 < dx < 2.4 and dy < 1.6


def arrives(c, h: Head, ss: float) -> bool:
    dx, dy = offsets(c, 1, h, ss)
    return -0.2 < dx < 1.9 and dy < 1.6


def height_error(c, p: Head, q: Head, ss: float) -> float:
    above = 1 if c.bulge > 0 else -1
    return sum(abs(above * (h.sign.y - tip[1]) / ss - 0.75) for h, tip in ((p, c.left), (q, c.right)))


def ties_and_slurs(score: Score, lines) -> None:
    """A curve is a tie when it joins the same place on the staff in two notes that follow each other, or else a slur.

    A slur can do that too (the note is then played twice). The engraver sets the two apart: the tips of slurs sit over
    the middle of the head and further away. How far exactly is measured on this document's own slurs.
    """
    candidates, slurs = [], []
    for reader, bars in lines:
        ss = reader.ss
        events = [e for bar in bars for e in bar.events if not e.grace]
        notes = [e for bar in bars for e in bar.events if e.kind == "note"]
        end = bars[-1].x1 if bars else reader.staff.x1
        for c in reader.curves:
            c.ss, c.starts, c.ends, c.coming, c.leaving, c.pair = ss, None, None, False, False, None
            if not notes:
                continue
            for tip, x in ((0, c.left[0]), (1, c.right[0])):
                near = []
                for k, e in enumerate(notes):
                    over = (x - e.x) / ss
                    if (-1.6 < over < (2.4 if e.flags else 1.6)) if tip == 0 else (-2.0 < over < 1.6):
                        near.append((abs(over) + 0.25 * e.far(*(c.left, c.right)[tip], ss), k))
                if near:
                    setattr(c, "starts" if tip == 0 else "ends", notes[min(near)[1]])
            c.coming = c.left[0] < notes[0].left - 0.2 * ss and (c.starts is None or c.left[0] < c.starts.x - 0.9 * ss)
            c.leaving = c.right[0] > end - 1.2 * ss and c.right[0] > notes[-1].right + 0.5 * ss
            if c.coming:
                c.starts = None
            if c.leaving:
                c.ends = None
            if c.coming or c.leaving:
                continue
            c.pairs = sorted(((height_error(c, p, q, ss), k, a, p, b, q) for k, (a, b) in enumerate(
                (a, b) for a in events for b in events if a.kind == b.kind == "note" and a.end == b.begin and a.x < b.x)
                for p in a.heads for q in b.heads if p.pos == q.pos and leaves(c, p, ss) and arrives(c, q, ss)), key=lambda m: m[:2])
            if c.pairs and not c.dashed:
                c.pair = c.pairs[0][2:]
                candidates.append(c)
            elif c.starts and c.ends and c.starts is not c.ends:
                slurs.append(c)
    side: tuple[list, list] = ([], [])
    for c in slurs:
        for tip, e in ((0, c.starts), (1, c.ends)):
            if e.stem is None or e.up != (c.bulge > 0):  # only where the tip sits at the head, not at the stem's end
                side[tip].append(offsets(c, tip, e.heads[-1] if c.bulge > 0 else e.heads[0], c.ss))
    middle = lambda v: sorted(v)[len(v) // 2]  # noqa: E731
    heights = [(offsets(c, 0, c.pair[1], c.ss)[1] + offsets(c, 1, c.pair[3], c.ss)[1]) / 2 for c in candidates]
    usual_tie = middle(heights) if len(heights) >= 4 else 0.8
    spread = middle([abs(h - usual_tie) for h in heights]) if len(heights) >= 4 else 0.05
    slur_x = [middle([d[0] for d in s]) if s else 0.0 for s in side]
    both = sorted(d[1] for s in side for d in s)
    slur_low = both[len(both) // 20] if len(both) >= 6 else 1.0
    for c, height in sorted(zip(candidates, heights), key=lambda t: t[0].pairs[0][0]):
        free = [m[2:] for m in c.pairs if not (m[3].tie_start and m[5].tie_stop)]
        a, p, b, q = free[0] if free else c.pair
        far = max(abs(offsets(c, 0, p, c.ss)[0] - slur_x[0]), abs(offsets(c, 1, q, c.ss)[0] - slur_x[1]))
        as_slurs = height > slur_low - 0.02 and height > usual_tie + 0.1 and far < 0.035  # placed exactly as the slurs are
        unlike_ties = height > slur_low - 0.02 and height > usual_tie + max(0.1, 5 * spread)
        if (q.acc and q.acc != p.acc) or as_slurs or unlike_ties:
            c.pair = None
            c.starts, c.ends = c.starts or a, c.ends or b
            if not q.acc:
                b.bar.notes.append("a slur between two equal notes, not a tie")
            continue
        if p.tie_start and q.tie_stop:  # two voices in unison: the second curve is the other voice's tie
            twins = [(a2, p2, b2, q2) for a2 in a.bar.events for p2 in a2.heads for b2 in b.bar.events for q2 in b2.heads
                     if p2.pos == p.pos == q2.pos and not p2.tie_start and not q2.tie_stop and a2.end == b2.begin == b.begin and a2.kind == b2.kind == "note"]
            if twins:
                a, p, b, q = twins[0]
        tie(a, p, b, q)
        c.used = "tie"
    across_lines(lines)
    draw_slurs(score, lines)


def tie(a: Event, p: Head, b: Event, q: Head) -> None:
    p.tie_start = q.tie_stop = True
    q.tied_from = (a, p)


def height_error_across(c, d, p: Head, q: Head) -> float:
    above = 1 if c.bulge > 0 else -1
    return abs(above * (p.sign.y - c.left[1]) / c.ss - 0.75) + abs(above * (q.sign.y - d.right[1]) / d.ss - 0.75)


def across_lines(lines) -> None:
    """Ties broken by the end of a line: one half leaves the last note, the other arrives at the first of the next."""
    for (reader, bars), (after, next_bars) in zip(lines, lines[1:]):
        if not bars or not next_bars:
            continue
        for c in reader.curves:
            for d in after.curves:
                if c.used or d.used or not c.leaving or not d.coming or c.dashed:
                    continue
                match = [(height_error_across(c, d, p, q), k, a, p, b, q) for k, (a, b) in enumerate((a, b) for a in bars[-1].events if a.kind == "note" and not a.grace
                         for b in next_bars[0].events if b.kind == "note" and not b.grace and a.end == b.begin)
                         for p in a.heads for q in b.heads
                         if p.pos == q.pos and leaves(c, p, c.ss) and arrives(d, q, d.ss) and not (q.acc and q.acc != p.acc)
                         and not (p.tie_start and q.tie_stop)]
                if match:
                    tie(*min(match, key=lambda m: m[:2])[2:])
                    c.used = d.used = "tie"


def draw_slurs(score: Score, lines) -> None:
    number, waiting = 0, []
    for reader, bars in lines:
        todo = [c for c in reader.curves if not c.used and any(e.kind == "note" for b in bars for e in b.events)]
        still = []
        for c in sorted((c for c in todo if c.coming), key=lambda c: c.right[0]):
            if waiting:
                slur, voice_event = waiting.pop(0)
                c.used = "slur"
                if c.leaving:
                    still.append((slur, voice_event))
                elif c.ends:
                    c.ends.slurs.append(("stop", slur))
                    score.slur_ends[slur] = (voice_event, c.ends)
        for slur, _ in waiting:
            bars[0].issues.append("a slur from the line before does not arrive")
            score.lost_slurs.append(slur)
        waiting = still
        for c in sorted((c for c in todo if not c.coming), key=lambda c: c.left[0]):
            if c.starts is not None and c.ends is None and not c.leaving:  # drawn on to a rest: it ends with the last note
                until = [e for b in bars for e in b.events if e.kind == "note" and c.starts.x < e.x < c.right[0]]
                c.ends = until[-1] if until else None
            if c.starts is None or (c.ends is None and not c.leaving) or c.starts is c.ends:
                if c.right[0] - c.left[0] < 2.2 * c.ss:
                    c.used = "scoop or fall"  # a jazz mark at one side of a note
                continue
            number += 1
            c.starts.slurs.append(("start", number))
            if c.dashed:
                score.dashed_slurs.add(number)
            c.used = "slur"
            if c.leaving:
                waiting.append((number, c.starts))
            else:
                c.ends.slurs.append(("stop", number))
                score.slur_ends[number] = (c.starts, c.ends)
    score.lost_slurs += [slur for slur, _ in waiting]
    for reader, _ in lines:
        for c in reader.curves:
            if not c.used and c.right[0] - c.left[0] < 2.2 * reader.ss:
                c.used = "scoop or fall"


# ---------------------------------------------------------------- voices and pitches

def clash(events: list[Event]) -> bool:
    return any(a is not b and a.begin < b.end and b.begin < a.end for a in events for b in events)


def voices(score: Score) -> None:
    """Notes that overlap go to different voices. A tied note stays in its voice, or the player would strike it again."""
    for bar in score.bars:
        timed = sorted((e for e in bar.events if not e.grace), key=lambda e: (e.onset, e.up is not True, e.y))
        if clash(timed):
            timed.sort(key=lambda e: e.cue)  # what others play goes last, to a voice that is free
        overlap = clash([e for e in timed if not e.cue])
        busy: dict[int, F] = {}
        for e in timed:
            wish = 1
            origin = next((h.tied_from[0] for h in e.heads if h.tie_stop), None)
            if origin is not None:
                wish = origin.voice
            elif overlap:
                wish = 1 if (e.up if e.kind == "note" and e.up is not None else e.y <= bar.staff.mid + 0.3 * bar.staff.ss) else 2
            for voice in [wish, 1, 2, 3, 4]:
                if busy.get(voice, bar.begin) <= e.begin:
                    e.voice = voice
                    busy[voice] = e.end
                    break
            else:
                bar.issues.append("more than four voices")
        for e in bar.events:
            if e.grace:
                e.voice = next((o.voice for o in timed if o.x > e.x and o.onset == e.onset), 1)
    for slur, (a, b) in score.slur_ends.items():
        if a.voice != b.voice:  # the player keeps slurs per voice; one that never ends would make everything legato
            score.lost_slurs.append(slur)
    for bar in score.bars:
        for e in bar.events:
            e.slurs = [s for s in e.slurs if s[1] not in score.lost_slurs]


def pitches(score: Score) -> None:
    key, clef = 0, ("clef.G", 30)
    for bar in score.bars:
        clef = bar.clef or clef
        key = bar.key if bar.key is not None else key
        base = {s: 1 for s in SHARPS[:key]} if key > 0 else {s: -1 for s in FLATS[:-key]} if key < 0 else {}
        local: dict[int, int] = {}
        for e in sorted(bar.events, key=lambda e: e.x):
            here = ([clef] + [(name, bottom) for x, name, bottom in sorted(bar.clefs) if x < e.x])[-1]
            for h in e.heads:
                h.diatonic = here[1] + h.pos
                if h.acc:
                    h.alter = local[h.diatonic] = ALTER[h.acc]
                elif h.tie_stop:
                    h.alter = h.tied_from[1].alter
                else:
                    h.alter = local.get(h.diatonic, base.get(STEPS[h.diatonic % 7], 0))
        if bar.clefs:
            clef = sorted(bar.clefs)[-1][1:]


# ---------------------------------------------------------------- repeats, endings, jumps

def jumps(score: Score, lines) -> None:
    codas, segnos = [], []
    words = [w for r, _ in lines for w in r.words]
    says_to_coda = any(re.search(r"\bto\s+coda\b", w.text, re.I) for w in words)
    open_ending: tuple[str, float] | None = None
    for reader, bars in lines:
        ss, staff = reader.ss, reader.staff
        if not bars:
            continue
        starts = lambda x: min(bars, key=lambda b: abs(b.x0 - x))  # noqa: E731
        ends = lambda x: min(bars, key=lambda b: abs(b.x1 - x))  # noqa: E731
        for s in reader.of("segno"):
            segnos.append(starts(s.cx))
            s.used = "jump"
        for s in reader.of("coda"):
            codas.append((starts(s.cx), ends(s.cx)))
            s.used = "jump"
        for w in reader.words:
            for pattern, kind in ((r"(?<![A-Za-z])D\.\s*S\.|(?<![A-Za-z])DS\s+al\b|dal\s+segno", "dalsegno"),
                                  (r"(?<![A-Za-z])D\.\s*C\.|(?<![A-Za-z])DC\s+al\b|da\s+capo", "dacapo"),
                                  (r"\bto\s+coda\b", "tocoda"), (r"^\s*fine\s*$", "fine")):
                if re.search(pattern, w.text, re.I):
                    ends(w.x1).jumps.append(kind)
                    w.used = "jump"
                    break
        flat = sorted((l for l in staff.page.lines if not l.used and abs(l.y0 - l.y1) < 0.1 and staff.top - 11 * ss < l.y0 < staff.top - 1.2 * ss
                       and l.x1 - l.x0 > 3 * ss and nearest(staff.page.staffs, (l.x0 + l.x1) / 2, l.y0) is not None
                       and l.x0 > staff.x0 - ss), key=lambda l: l.x0)
        upright = [v for v in staff.page.lines if abs(v.x0 - v.x1) < 0.1 and 0.8 * ss < v.y1 - v.y0 < 4 * ss]
        for l in flat:
            hook = [v for v in upright if abs(v.x0 - l.x0) < 0.4 * ss and abs(v.y0 - l.y0) < 0.4 * ss]
            closed = [v for v in upright if abs(v.x0 - l.x1) < 0.4 * ss and abs(v.y0 - l.y0) < 0.4 * ss]
            label = [w for w in staff.page.words if not w.used and re.fullmatch(r"[1-9](\s*[.,\-–]\s*[1-9]?)*\.?", w.text)
                     and 0 <= w.x0 - l.x0 < 3 * ss and l.y0 - ss < (w.y0 + w.y1) / 2 < l.y0 + 3 * ss]
            inside = [b for b in bars if b.x0 > l.x0 - 2.5 * ss and b.x0 < l.x1 - ss or (b is bars[0] and l.x0 < b.x1 and l.x0 < staff.x0 + 9 * ss and b.x0 < l.x1 - ss)]
            below = min((s.top - l.y0, s.number) for s in staff.page.staffs if s.top > l.y0)[1] == staff.number
            if not inside or not below:
                continue
            if hook and label:
                number = re.sub(r"[^\d]+", ",", label[0].text).strip(",")
                inside[0].endings.append(("start", number))
                label[0].used = "ending"
            elif open_ending and not hook and l.x0 < bars[0].x1:
                number = open_ending[0]
            else:
                continue
            l.used = "ending"
            for v in hook + closed:
                v.used = v.used or "ending"
            if not closed and l.x1 > bars[-1].x1 - 1.5 * ss and not bars[-1].repeat_end and bars[-1] is inside[-1]:
                open_ending = (number, l.y0)
                last_open = inside[-1]
            else:
                inside[-1].endings.append(("stop", number))
                open_ending = None
        if open_ending and last_open not in bars:  # it did not go on here after all
            last_open.endings.append(("stop", open_ending[0]))
            open_ending = None
    if open_ending:
        last_open.endings.append(("stop", open_ending[0]))
    if codas:
        if not says_to_coda and len(codas) > 1:
            codas[0][1].jumps.append("tocoda")
            codas = codas[1:]
        codas[-1][0].jumps.append("coda")
    for bar in segnos[:1]:
        bar.jumps.append("segno")
    every = [j for b in score.bars for j in b.jumps]
    if "dacapo" in every and "segno" not in every:
        score.bars[0].jumps.append("top")
    for a, b in (("dalsegno", "segno"), ("tocoda", "coda"), ("coda", "tocoda")):
        if a in every and b not in every:
            score.issues.append(f"{a} on the page but no {b}")
    if "fine" in every:
        score.issues.append("Fine is not supported by the player")
    score.jumps = every


def hairpins(lines) -> None:
    """Crescendo and diminuendo: two strokes that meet at one end."""
    number = 0
    for reader, bars in lines:
        ss, staff = reader.ss, reader.staff
        if not bars:
            continue
        strokes = [l for l in staff.page.lines if not l.used and l.x1 - l.x0 > 0.9 * ss and 0.03 * ss < abs(l.y1 - l.y0) < 0.5 * (l.x1 - l.x0)
                   and staff.x0 - ss < l.x0 and l.x1 < staff.x1 + 3 * ss and (0 < l.y0 - staff.bottom < 10 * ss or 0 < staff.top - l.y0 < 8 * ss)
                   and nearest(staff.page.staffs, (l.x0 + l.x1) / 2, l.y0) is not None]
        for k, a in enumerate(strokes):
            for b in strokes[k + 1:]:
                if a.used or b.used or abs(a.x0 - b.x0) > 0.4 * ss or abs(a.x1 - b.x1) > 0.4 * ss or (a.y1 - a.y0) * (b.y1 - b.y0) > 0:
                    continue
                left, right = abs(a.y0 - b.y0), abs(a.y1 - b.y1)
                if min(left, right) > 0.35 * ss or max(left, right) < 0.5 * ss:
                    continue
                above = [s for s in staff.page.staffs if s.bottom < min(a.y0, b.y0)]
                if a.y0 > staff.bottom and above[-1] is not staff:
                    continue
                a.used = b.used = "hairpin"
                number += 1
                where(bars, a.x0).wedges.append((a.x0, "crescendo" if left < right else "diminuendo", number))
                where(bars, a.x1).wedges.append((a.x1, "stop", number))


def rehearsal_letters(score: Score, lines) -> None:
    """A letter or a number in a frame above a bar line; or a lone letter there, which may be a framed one in a font of its own."""
    found = []
    for page in score.pages:
        here = [(r, b) for r, b in lines if r.staff.page is page and b]
        for w in page.words:
            x, y = (w.x0 + w.x1) / 2, (w.y0 + w.y1) / 2
            below = [(r.staff.top, k) for k, (r, _) in enumerate(here) if r.staff.top > y and r.staff.x0 - 6 * r.ss < x < r.staff.x1]
            if not below or len(w.text) > 24:
                continue
            reader, bars = here[min(below)[1]]
            ss = reader.ss
            start = min(bars, key=lambda b: min(abs(b.x0 - w.x0), abs((b.head or b.x0) - w.x0)))
            framed = any(b[0] - 1 < x < b[2] + 1 and b[1] - 1 < y < b[3] + 1 and b[2] - b[0] < 60 for b in page.boxes)
            first = min([e.left for e in start.events] + [start.x1])
            at_start = start.x0 - 4 * ss < w.x0 < start.x0 + 4 * ss or (start.first_on_line and w.x0 < first + 2 * ss)
            alone = not any(o is not w and o.font == w.font and abs(o.y1 - w.y1) < 0.4 * w.size and -1.5 * w.size < o.x0 - w.x1 and o.x1 - w.x0 < 1.5 * w.size
                            and o.x0 - w.x1 < 1.5 * w.size for o in page.words)
            lone = len(w.text) == 1 and w.text.isalpha() and alone and w.size > (3.5 if w.text.islower() else 2) * ss
            if reader.staff.top - y < 10 * ss and at_start and (framed or lone and not w.used):
                found.append((start, w, framed))
    lone = [w.text for _, w, framed in found if not framed]
    found = [(bar, w) for bar, w, framed in found if framed or lone.count(w.text) == 1]  # the same letter again and again means something else
    letters = [w for _, w in found if not w.coded]
    if letters:  # glyph numbers only: believed when they run on like letters do, and then the first one is A
        runs_on = all(len(w.text) == 1 for w in letters) and all(ord(b.text) == ord(a.text) + 1 for a, b in zip(letters, letters[1:]))
        first = ord(letters[0].text[0])
        for w in letters:
            w.text = chr(ord("A") + ord(w.text[0]) - first) if runs_on and len(letters) > 1 else ""
    for bar, w in found:
        w.used = "rehearsal"
        if w.text:
            bar.rehearsals.append(w.text.upper() if len(w.text) == 1 else w.text)


# ---------------------------------------------------------------- words

def instructions(score: Score, lines) -> None:
    """rit., cresc., a tempo, Solo: every text goes to the bar it begins in, or to the tempo number it stands in front of."""
    with_a_number = {id(w) for b in score.bars for t in b.tempos for w in t.words}
    for page in score.pages:
        here = [(r, b) for r, b in lines if r.staff.page is page and b]
        rows = Counter((w.font, w.size, round(w.y1)) for w in page.words if not w.used)
        for w in page.words if here else ():
            text = wording(w)
            if w.used or not text:
                continue
            if id(w) not in with_a_number:
                x, y = w.x0, (w.y0 + w.y1) / 2
                near = min(r.staff.off(y) for r, _ in here) <= NEAR
                reader, bars = min(here, key=lambda line: distance(w, *line))
                dynamic = next(((r, b, s) for r, b in here for s in r.of("dyn.") if abs(s.cy - y) < r.ss and -0.5 * r.ss < w.x0 - s.box[2] < 1.5 * r.ss), None)
                if dynamic:  # "p dolce" is one mark
                    near, (reader, bars, sign) = True, dynamic
                    x = sign.box[0]
                if not near and not (reader.staff.off(y) < REACH and (TEMPO_WORDS.search(text) or LOUDNESS_WORDS.search(text))):
                    continue
                if y > reader.staff.mid and rows[w.font, w.size, round(w.y1)] >= 5:  # nothing else stands in a row under the notes
                    w.used = "lyrics"
                    continue
                begins_in(bars, x, reader.ss).words.append((x, w))
            w.text, w.used = text, "words"


def distance(w: Words, reader, bars: list[Bar]) -> float:
    """How far a text is from a line of music, in staff spaces. Texts step aside for low notes and long stems, so those count as part
    of the line. Between two lines, tempo words mostly belong to the one below and loudness words to the one above."""
    ss, staff, y = reader.ss, reader.staff, (w.y0 + w.y1) / 2
    ys = [staff.top, staff.bottom]
    for e in (e for b in bars for e in b.events if e.left < w.x1 + ss and e.right > w.x0 - ss):
        ys += [h.sign.y for h in e.heads] + ([e.stem.y0, e.stem.y1] if e.stem else [])
    usual = (TEMPO_WORDS if y < staff.mid else LOUDNESS_WORDS).search(w.text)
    return (max(min(ys) - y, y - max(ys), 0) + max(staff.x0 - w.x1, w.x0 - staff.x1, 0)) / ss - (2 if usual else 0)


def wording(w: Words) -> str:
    """What a person reads there. Nothing for a number, a single letter, or letters that are only the numbers of glyphs."""
    text = " ".join(re.sub("[\ufb00-\ufb06]", lambda m: unicodedata.normalize("NFKC", m[0]), w.text).split())  # fi and fl may be one sign
    unreadable = not w.coded or any(c == "\ufffd" or unicodedata.category(c) in ("Cc", "Cn", "Co", "Cs") for c in text)
    letters = [c for c in text if c.isalnum()]
    word = len(letters) > 1 and any(c.isalpha() for c in letters) or any(unicodedata.category(c) == "Lo" for c in letters)  # one Chinese character is a word
    return text if word and not unreadable else ""


# ---------------------------------------------------------------- checks

def check(score: Score, lines) -> None:
    if sum(len(b.events) for b in score.bars) < len(score.staffs) and sum(b.count for b in score.bars) < 2 * len(score.staffs):
        score.issues.append("almost nothing to read on these staves: not a vector score, or a font that is not understood")
    for bar in score.bars:
        if bar.count == 1 and bar.events and bar.sounding != bar.nominal and not bar.implicit:
            bar.issues.append(f"adds up to {bar.sounding} of {bar.nominal} quarters")
    boxed = framed_numbers(score, lines)
    shift = 0
    for reader, bars in lines:
        ss, staff = reader.ss, reader.staff
        if not bars:
            score.issues.append(f"line {staff.number}: no bars")
            continue
        close = []
        for w in reader.words:
            y = (w.y0 + w.y1) / 2
            if not w.used and re.fullmatch(r"\d{1,3}", w.text) and w.x0 < staff.x0 + 4 * ss and staff.off(y) < 6 and (y < staff.top + 0.5 * ss or y > staff.bottom):
                close.append((staff.off(y), int(w.text), w))
        if close:  # a page number stands further away than the bar number
            _, number, w = min(close, key=lambda c: c[0])
            w.used = "bar number"
            score.printed.append((f"line {staff.number}", number, bars[0].number + shift))
            if number != bars[0].number + shift:
                bars[0].issues.append(f"the page says bar {number}, counted {bars[0].number + shift}")
                shift = number - bars[0].number  # say it once, then count on from there
        for bar in bars:
            if not bar.simile:
                ledger_check(reader, bar)
            if any(t.count is None for t in bar.tempos):
                bar.issues.append("a tempo is printed here, its number could not be read")
        for s in reader.signs:
            if s.used:
                continue
            if not s.name:
                if s.box[3] - s.box[1] < 3.3 * ss and any(-0.2 * ss < h.sign.box[0] - s.box[2] < 1.1 * ss and abs(h.sign.y - s.cy) < 0.8 * ss
                                                          for b in bars for e in b.events for h in e.heads):
                    where(bars, s.cx).issues.append(f"unknown sign in front of a note, x={s.cx:.0f}")
                elif s.score and staff.off(s.cy) < 1:
                    where(bars, s.cx).notes.append(f"unknown sign {s.font} {s.code:#x}")
                continue
            if s.name == "bracket":
                continue
            if s.name.startswith("note.") and s.font == "outline" and s.cy < staff.top:
                where(bars, s.cx).issues.append("a tempo is printed here, its number could not be read")
                continue
            if s.name.startswith(("note.", "clef.perc", "mordent", "turn", "tuplet.", "tremolo.", "repeat.bar")) and staff.off(s.cy) > 0:
                continue
            if s.name.startswith("acc.") and staff.off(s.cy) > 0.8 and (any(
                    -0.5 * ss < s.box[0] - w.x1 < 1.2 * ss and w.y0 - ss < s.cy < w.y1 + ss for w in staff.page.words) or staff.off(s.cy) > 3.5 and not any(
                    abs(h.sign.y - s.y) < ss and abs(h.sign.cx - s.cx) < 6 * ss for b in bars for e in b.events for h in e.heads)):
                s.used = "part of a text"  # Clarinet in B flat
                continue
            if s.name == "dot" and staff.off(s.cy) > 6:
                continue
            where(bars, s.cx).issues.append(f"{s.name} at x={s.cx:.0f} not used")
        for c in reader.curves:
            if not c.used:
                where(bars, c.left[0]).issues.append(f"curve x={c.left[0]:.0f}-{c.right[0]:.0f} not used")
        for shape in staff.page.shapes:
            x0, y0, x1, y1 = shape.box
            if not shape.used and staff.off((y0 + y1) / 2) < 3 and staff.x0 < x1 and x0 < staff.x1:
                where(bars, x0).issues.append(f"filled shape x={x0:.0f}-{x1:.0f} not used")
        for l in staff.page.lines:
            if not l.used and abs(l.x0 - l.x1) < 0.1 and l.y0 < staff.bottom - ss and l.y1 > staff.top + ss and staff.x0 - ss < l.x0 < staff.x1 + ss:
                where(bars, l.x0).issues.append(f"upright line x={l.x0:.0f} not used")
    agree = [bar.number == n for bar, n in boxed]
    rising = [n for _, n in sorted(boxed, key=lambda t: (t[0].staff.number, t[0].x0))]
    if sum(agree) >= 2 and rising == sorted(set(rising)):  # here the framed numbers are bar numbers
        for bar, n in boxed:
            score.printed.append(("framed", n, bar.number))
            if n != bar.number:
                bar.issues.append(f"the page says bar {n}, counted {bar.number}")


def framed_numbers(score: Score, lines) -> list[tuple[Bar, int]]:
    """Numbers in a frame stand above the staff they belong to, at the bar line where their bar starts."""
    out = []
    for page in score.pages:
        here = [(r, b) for r, b in lines if r.staff.page is page and b]
        for w in page.words:
            x, y = (w.x0 + w.x1) / 2, (w.y0 + w.y1) / 2
            if not re.fullmatch(r"\d{1,3}", w.text) or not any(b[0] - 1 < x < b[2] + 1 and b[1] - 1 < y < b[3] + 1 and b[2] - b[0] < 60 for b in page.boxes):
                continue
            below = [(r.staff.top, k) for k, (r, _) in enumerate(here) if r.staff.top > y]
            if below:
                w.used = "rehearsal"
                out.append((min(here[min(below)[1]][1], key=lambda b: abs(b.x0 - x)), int(w.text)))
    return out


def ledger_check(reader, bar: Bar) -> None:
    """A note above or below the staff must have its ledger lines, or it belongs to another staff."""
    ss, staff = reader.ss, reader.staff
    flat = [l for l in staff.page.lines if abs(l.y0 - l.y1) < 0.15 and l.x1 - l.x0 < 8 * ss]
    for e in bar.events:
        for h in e.heads:
            found, need = ledger_lines(staff, h.sign, flat)
            if len(found) < need:
                bar.issues.append(f"x={h.sign.cx:.0f}: ledger line missing")


def begins_in(bars: list[Bar], x: float, ss: float) -> Bar:
    """The bar a line of text is meant for. It may begin a little to the left of the bar line, or over a new key or time signature."""
    return ([b for b in bars if min(b.x0, b.head or b.x0) - 1.5 * ss <= x] or bars[:1])[-1]


def where(bars: list[Bar], x: float) -> Bar:
    return min(bars, key=lambda b: 0 if b.x0 <= x <= b.x1 else min(abs(b.x0 - x), abs(b.x1 - x)))
