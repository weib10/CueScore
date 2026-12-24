import { beatInQuarters } from "../site/app/metronome";
import type { TempoPoint } from "../site/app/testSong";
import type { Amount, ScoreWord } from "./scoreWords";

type TimeSignature = { beats: number; beatType: number };
type TempoWord = Extract<ScoreWord, { kind: "tempo" | "change" | "sameBeat" | "return" | "gradual" }>;

/** A printed speed, or a word about the speed. `offset` is in quarters from the start of its bar, at most to its end. */
export type TempoMark = { offset: number; printed?: string } & ({ kind: "number"; bpm: number } | TempoWord);

/** What the plan needs to know of a bar. Bars come in the order they are printed; `at` is where one starts, in quarters. */
export type TempoBar = {
  at: number;
  duration: number;
  timeSignature?: TimeSignature;
  tempoMarks: TempoMark[];
  /** The notes and rests under a fermata. */
  holds: Array<{ offset: number; duration: number }>;
  /** Where a section ends: a double bar line, a repeat sign, a D.S., the start of the coda. */
  sectionLine: { atStart: boolean; atEnd: boolean };
};

type Speed = { bpm: number; passing?: true };
/** `index`: the bar a mark stands in, which may be at its end, where the next bar starts. */
type PartPoint = { at: number; index?: number } & Speed;
/** `start` is the speed a bar is entered with, from wherever the music jumps to it. */
export type BarTempo = { start: Speed; points: Array<{ offset: number } & Speed> };

/** How much a word changes the speed by; più and meno mosso in both directions. */
const changes: Record<Amount, number> = { little: .075, normal: .15, much: .3 };
/** What a gradual change arrives at. */
const slowed: Record<Amount, number> = { little: .8, normal: .65, much: .5 };
const hurried: Record<Amount, number> = { little: 1.12, normal: 1.25, much: 1.5 };

/** Two positions this close are the same one. */
const same = .001;
/** A gradual change whose end is further away than this is over after `openGradual`. */
const longestGradual = 40;
const openGradual = 16;
/** A gradual change is played in steps of this length. */
const stepLength = .5;
/** A fermata adds this share of the note, and never more than `longestHold` quarters. */
const held = .9;
const longestHold = 2;
/** A pause is made of the last moment before it: this much of a quarter, slowed down until it lasts a beat. */
export const pauseLength = .04;

const beatOf = (bar: TempoBar | undefined) => (bar?.timeSignature ? beatInQuarters(bar.timeSignature) : 1);

/** A printed number wins over the words of its bar, but for one about what happens after it. */
function marksThatCount({ tempoMarks }: TempoBar): TempoMark[] {
  return tempoMarks.some(({ kind }) => kind === "number")
    ? tempoMarks.filter(({ kind }) => kind === "number" || kind === "gradual") : tempoMarks;
}

/** The bars in which a word about the speed is about the start of the piece: the first, or the one after a pickup. */
const openingBars = 2;

/** The speed a part starts at: its first number, or a word right at the start. */
export function openingTempo(bars: TempoBar[]): { bpm: number; isNumber: boolean; printed?: string } | undefined {
  for (const [index, bar] of bars.entries()) {
    for (const mark of marksThatCount(bar)) {
      if (mark.kind === "number") return { bpm: mark.bpm, isNumber: true, printed: mark.printed };
      if (mark.kind === "tempo" && index < openingBars) return { bpm: mark.beatsPerMinute * beatOf(bar), isNumber: false, printed: mark.printed };
    }
  }
  return undefined;
}

/** The speed of every bar of a part that starts at `startBpm`. */
export function tempoPlan(bars: TempoBar[], startBpm: number): BarTempo[] {
  const end = bars.reduce((last, bar) => Math.max(last, bar.at + bar.duration), 0);
  const marks = bars.flatMap((bar, index) => marksThatCount(bar).map((mark) => ({
    ...mark, index, at: bar.at + Math.max(0, Math.min(bar.duration, mark.offset)),
  }))).sort((a, b) => a.at - b.at || Number(a.kind === "gradual") - Number(b.kind === "gradual"));
  const opening = marks.find(({ kind }) => kind === "number" || kind === "tempo");
  const sectionLines = bars.flatMap(({ at, duration, sectionLine }) => [
    ...(sectionLine.atStart ? [at] : []), ...(sectionLine.atEnd ? [at + duration] : []),
  ]);
  const holds = bars.flatMap((bar) => bar.holds.map(({ offset, duration }) => ({ from: bar.at + offset, to: bar.at + offset + duration })));

  const points: PartPoint[] = [];
  let speed = startBpm;
  let beforeGradual: number | undefined;
  let beforeChange: number | undefined;
  let gradual: { direction: number; to: number; bpm: number } | undefined;
  for (const mark of marks) {
    if (mark.kind === "gradual") {
      const { at, direction, amount } = mark;
      if (gradual?.direction === direction && at < gradual.to - same) continue;
      const next = Math.min(
        marks.find((other) => other.kind !== "gradual" && other.at > at + same)?.at ?? end,
        sectionLines.find((line) => line > at + same) ?? end,
        // The held note is where a rit. leads to, but not one that goes on "to the end".
        ...(mark.farAhead ? [] : holds.filter(({ to }) => to > at + same).map(({ to }) => to)),
      );
      const to = Math.min(
        mark.farAhead || next - at <= longestGradual ? next : at + openGradual,
        marks.find((other) => other.kind === "gradual" && other.direction !== direction && other.at > at + same)?.at ?? end,
      );
      if (to <= at + same) continue;
      // Rit. and then accel.: the second one starts from where the first has got to.
      const from = gradual && gradual.direction !== direction && at < gradual.to + same ? gradual.bpm : speed;
      const goal = marks.filter((other) => Math.abs(other.at - to) < same)
        .map((other) => (other.kind === "number" ? other.bpm : other.kind === "tempo" ? other.beatsPerMinute * beatOf(bars[other.index]) : undefined))
        .find((bpm) => bpm !== undefined);
      const usual = from * (direction > 0 ? hurried : slowed)[amount];
      const target = goal !== undefined && (goal - usual) * direction > 0 ? goal : usual;
      const steps = Math.ceil((to - at) / stepLength - same);
      for (let step = 0; step < steps; step += 1) {
        points.push({ at: at + step * stepLength, bpm: from + (target - from) * (step + 1) / steps, passing: true });
      }
      points.push({ at: to, bpm: speed });
      beforeGradual = speed;
      gradual = { direction, to, bpm: target };
      continue;
    }
    gradual = undefined;
    if (mark.kind === "change") {
      beforeChange = speed;
      speed *= 1 + mark.direction * changes[mark.amount];
    } else if (mark.kind === "return" && mark.to === "before") {
      speed = beforeGradual ?? beforeChange ?? speed;
    } else {
      if (mark.kind === "number") speed = mark.bpm;
      else if (mark.kind === "tempo") speed = mark === opening && mark.index < openingBars ? startBpm : mark.beatsPerMinute * beatOf(bars[mark.index]);
      else if (mark.kind === "return") speed = startBpm;
      else speed *= inQuartersOrDotted(beatOf(bars[mark.index]) / beatOf(bars[mark.index - 1]));
      beforeGradual = undefined;
      beforeChange = undefined;
    }
    points.push({ at: mark.at, index: mark.index, bpm: speed });
  }

  const played = withHolds(points, holds, startBpm);
  let start: Speed = { bpm: startBpm };
  let next = 0;
  return bars.map((bar, index) => {
    const planned: BarTempo = { start, points: [] };
    const barEnd = bar.at + bar.duration;
    while (next < played.length && (played[next].index === index || played[next].at < barEnd - same)) {
      const { at, bpm, passing } = played[next];
      start = { bpm, ...(passing ? { passing } : {}) };
      planned.points.push({ offset: Math.max(0, at - bar.at), ...start });
      next += 1;
    }
    return planned;
  });
}

/** "L'istesso tempo" keeps the beat: a quarter gets faster where a dotted one takes over the beat, and the other way round. */
function inQuartersOrDotted(ratio: number): number {
  return Math.abs(ratio - 1.5) < same || Math.abs(ratio - 1 / 1.5) < same ? ratio : 1;
}

/** The same speeds with the held notes slowed down: a fermata lengthens its note on top of everything else. */
function withHolds(points: PartPoint[], holds: Array<{ from: number; to: number }>, startBpm: number): PartPoint[] {
  let result = points;
  let heldUntil = -Infinity;
  for (const { from, to } of [...holds].sort((a, b) => a.from - b.from || b.to - a.to)) {
    if (from < heldUntil - same || to <= from + same) continue;
    heldUntil = to;
    const length = to - from;
    const slower = length / (length + Math.min(length * held, longestHold));
    const speedAt = (at: number): Speed => result.filter((point) => point.at < at + same).pop() ?? { bpm: startBpm };
    const atEnd = result.filter((point) => point.at > to - same);
    result = [
      ...result.filter((point) => point.at < from + same),
      ...[{ ...speedAt(from), at: from }, ...result.filter((point) => point.at > from + same && point.at < to - same)]
        .map((point) => ({ at: point.at, bpm: point.bpm * slower, passing: true as const })),
      ...(atEnd[0]?.at < to + same ? [] : [{ ...speedAt(to), at: to, index: undefined }]),
      ...atEnd,
    ];
  }
  return result;
}

/** The same speeds with a silence of one beat, at the speed of the piece, in the last `pauseLength` before `beat`. */
export function withPause(tempoMap: TempoPoint[], beat: number, bar: TempoBar): TempoPoint[] {
  const from = beat - pauseLength;
  const before = tempoMap.filter((point) => point.beat < beat - same);
  const after = tempoMap.filter((point) => point.beat > beat - same);
  const last = before[before.length - 1];
  const { bpm } = before.filter(({ passing }) => !passing).pop() ?? last;
  return [
    ...before.filter((point) => point.beat < from + same),
    { beat: from, bpm: bpm * pauseLength / beatOf(bar), passing: true },
    ...(after[0]?.beat < beat + same ? [] : [{ ...last, beat }]),
    ...after,
  ];
}
