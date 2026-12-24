import type { Direction } from "./scoreWords";

/** How loud each printed level is, softest first. From one row to the next is one step. */
const levels: Record<string, number> = {
  pppp: .18, ppp: .24, pp: .32, p: .4, mp: .52,
  mf: .66, f: .78, ff: .9, fff: .98, ffff: 1,
};
const steps = Object.values(levels);

/** The signs that hit a note, and how soft it is after that; without one, nothing after the note changes. */
const attackSigns: Record<string, { then?: number }> = {
  sf: {}, sfz: {}, sffz: {}, fz: {}, rf: {}, rfz: {},
  fp: { then: levels.p }, sfp: { then: levels.p }, ffp: { then: levels.p }, sfpp: { then: levels.pp },
};

/** The loudness of a part that has no level mark yet. */
export const unmarkedLevel = .7;

/** Positions are in quarters from the start of the part, in the order it is printed. */
export type LoudnessMark = { at: number } & (
  | { kind: "level"; velocity: number }
  | { kind: "attack"; then?: number }
  /** A hairpin with its `stop`, or a word. */
  | { kind: "swell"; direction: Direction; stop?: number; farAhead?: boolean }
);

/** A stretch where the loudness is not the printed level: it goes in a straight line from `start` to `end`. */
export type LoudnessStretch = { from: number; to: number; start: number; end: number };

/** How loud a note with sf or fp begins, and whether it is soft right after that. */
export type Attack = { velocity: number; drops: boolean };

export type PartLoudness = {
  stretches: LoudnessStretch[];
  attackAt: (at: number) => Attack | undefined;
};

/** The loudness mark a dynamics sign of this name stands for. */
export function loudnessSign(name: string): { kind: "level"; velocity: number } | { kind: "attack"; then?: number } | undefined {
  if (Object.hasOwn(levels, name)) return { kind: "level", velocity: levels[name] };
  return Object.hasOwn(attackSigns, name) ? { kind: "attack", ...attackSigns[name] } : undefined;
}

/** Two positions this close are the same one. */
const same = .001;
/** A hairpin longer than this is a misreading, and a word does not reach further for its goal. */
const longestSwell = 32;
/** How long a swell lasts that has no end to go to. */
const openSwell = 8;
/** A level this soon after the end of a swell is its goal, and a swell this soon after one like it is the rest of it. */
const joins = 1;
/** An attack that drops is soft after this long. */
const attackLength = .25;

const inOrder = { level: 0, attack: 1, swell: 2 };

const valueOf = ({ from, to, start, end }: LoudnessStretch, at: number): number => (
  start + (end - start) * Math.max(0, Math.min(1, (at - from) / (to - from)))
);

function stepFrom(velocity: number, direction: Direction): number {
  const distances = steps.map((step) => Math.abs(step - velocity));
  const row = distances.indexOf(Math.min(...distances)) + direction;
  return steps[Math.max(0, Math.min(steps.length - 1, row))];
}

/**
 * The loudness of a part from its marks. `entries` are the notes that come in after a rest: a swell that led to no
 * printed level is over there, and so is the soft music after an fp. Otherwise a part full of unmarked hairpins would
 * drift away, and one mark that is missing after an fp would keep it soft to the end.
 */
export function partLoudness(marks: LoudnessMark[], entries: number[]): PartLoudness {
  const ordered = [...marks].sort((a, b) => a.at - b.at || inOrder[a.kind] - inOrder[b.kind]);
  const printed = ordered.flatMap((mark) => (
    mark.kind === "level" ? [{ at: mark.at, velocity: mark.velocity, goal: true }]
      : mark.kind === "attack" && mark.then !== undefined ? [{ at: mark.at, velocity: mark.then, goal: false }] : []
  ));
  const printedBefore = (at: number) => printed.findLast((level) => level.at < at - same)?.velocity ?? unmarkedLevel;

  const swells: Array<{ from: number; to: number; direction: Direction }> = [];
  for (const mark of ordered) {
    if (mark.kind !== "swell") continue;
    const before = swells.at(-1);
    if (before && before.direction !== mark.direction && mark.at < before.from + same) continue;
    const turn = ordered.find((other) => other.at > mark.at + same && (
      other.kind === "level" || (other.kind === "attack" && other.then !== undefined)
      || (other.kind === "swell" && other.direction !== mark.direction)
    ))?.at ?? Infinity;
    const stop = mark.stop !== undefined && mark.stop > mark.at + same && mark.stop <= mark.at + longestSwell ? mark.stop : undefined;
    const reachable = mark.farAhead ? turn < Infinity : turn <= mark.at + longestSwell;
    const to = stop !== undefined ? Math.min(stop, turn) : reachable ? turn : mark.at + openSwell;
    const goesOn = before && before.direction === mark.direction && mark.at <= before.to + joins + same
      && !printed.some((level) => level.at > before.from + same && level.at <= mark.at + same);
    if (goesOn) before.to = Math.max(before.to, to);
    else swells.push({ from: mark.at, to, direction: mark.direction });
  }

  const softs = printed.filter(({ goal }) => !goal);
  for (const { at: from } of softs) {
    const entry = entries.find((at) => at > from + same && !swells.some((swell) => swell.from < at - same && swell.to > at + same));
    if (entry === undefined || printed.some(({ at }) => at > from + same && at < entry + same)) continue;
    const velocity = printed.findLast((level) => level.goal && level.at < from + same)?.velocity ?? unmarkedLevel;
    printed.push({ at: entry, velocity, goal: false });
    printed.sort((a, b) => a.at - b.at);
  }

  const stretches: LoudnessStretch[] = softs.flatMap(({ at: from, velocity }) => {
    const to = Math.min(
      printed.find(({ at }) => at > from + same)?.at ?? Infinity,
      swells.find((swell) => swell.from > from - same)?.from ?? Infinity,
    );
    return to > from + same ? [{ from, to, start: velocity, end: velocity }] : [];
  });
  /** How loud it has got when it arrives here. */
  const arrivesAt = (at: number) => {
    const stretch = stretches.find(({ from, to }) => from < at - same && at <= to + same);
    return stretch ? valueOf(stretch, at) : printedBefore(at);
  };
  swells.forEach(({ from, to, direction }, index) => {
    const level = printed.find(({ at }) => Math.abs(at - from) < same)?.velocity;
    const start = level ?? (swells[index - 1]?.direction === direction ? printedBefore(from) : arrivesAt(from));
    const goal = printed.find((next) => next.goal && next.at > to - same && next.at < to + joins + same);
    const reached = goal !== undefined && (goal.velocity - start) * direction > 0;
    const end = reached ? goal.velocity : stepFrom(start, direction);
    const until = Math.min(
      printed.find(({ at }) => at > to - same)?.at ?? Infinity,
      swells[index + 1]?.from ?? Infinity,
      (reached ? undefined : entries.find((at) => at > to - same)) ?? Infinity,
    );
    stretches.push({ from, to, start, end });
    if (until > to + same) stretches.push({ from: to, to: until, start: end, end });
  });

  const key = (at: number) => Math.round(at / same);
  const attacks = new Map(ordered.filter((mark) => mark.kind === "attack").map(({ at, then }) => {
    const level = printed.find((each) => each.goal && Math.abs(each.at - at) < same)?.velocity;
    return [key(at), { velocity: Math.min(1, Math.max(levels.f, level ?? arrivesAt(at)) * 1.2), drops: then !== undefined }];
  }));
  stretches.sort((a, b) => a.from - b.from);
  return { stretches, attackAt: (at) => attacks.get(key(at)) };
}

type Moment = { at: number; velocity: number };

/**
 * How the loudness of a sounding note goes on after `from`. Where nothing swells it stays as it is, also when another
 * level is printed under it. `last` is the moment up to which the note's loudness is written down.
 */
export function followLoudness(stretches: LoudnessStretch[], last: Moment, from: number, to: number): Moment[] {
  const moments: Moment[] = [];
  const goTo = (at: number, next: number) => { last = { at, velocity: next }; moments.push(last); };
  for (const stretch of stretches) {
    const start = Math.max(from, stretch.from);
    const end = Math.min(to, stretch.to);
    if (end < start + same) continue;
    const level = valueOf(stretch, start);
    const jumps = Math.abs(level - last.velocity) > same;
    const swells = stretch.start !== stretch.end;
    if (!jumps && !swells) continue;
    if (start > last.at + same) goTo(start, last.velocity);
    if (jumps) {
      const caught = Math.min(start + attackLength, (start + end) / 2);
      goTo(caught, valueOf(stretch, caught));
    }
    if (swells) goTo(end, valueOf(stretch, end));
  }
  return moments;
}

/** How loud a note is that starts at `from` under this printed level, and how it goes on. `held`: it keeps the loudness of its sf. */
export function noteLoudness(
  stretches: LoudnessStretch[],
  { level, attack }: { level: number; attack?: Attack },
  from: number,
  to: number,
): { velocity: number; moments: Moment[]; held: boolean } {
  const lineAt = (at: number) => {
    const stretch = stretches.find((each) => each.from <= at + same && at < each.to - same);
    return stretch ? valueOf(stretch, at) : level;
  };
  if (!attack) {
    const velocity = lineAt(from);
    return { velocity, moments: followLoudness(stretches, { at: from, velocity }, from, to), held: false };
  }
  if (!attack.drops) return { velocity: attack.velocity, moments: [], held: true };
  const at = Math.min(from + attackLength, (from + to) / 2);
  const soft = { at, velocity: lineAt(at) };
  return { velocity: attack.velocity, moments: [soft, ...followLoudness(stretches, soft, at, to)], held: false };
}
