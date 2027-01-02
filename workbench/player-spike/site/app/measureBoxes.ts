import type { MeasureOccurrence, MeasureRect } from "./testSong";

/** A rectangle in page fractions (0–1), as measure-map.json stores it. */
export type BoxRect = { x: number; y: number; width: number; height: number };

/**
 * One rectangle the player uses for its highlight and tap target, as developer mode draws it: the measures it
 * covers (several when they share it, e.g. a multi-measure rest), their printed numbers and a label.
 * `keys` name the measures across two versions of a score: the printed number, with "#2", "#3"… added
 * when the same number is printed again.
 */
export type MeasureBox = {
  key: string;
  ids: string[];
  numbers: number[];
  keys: string[];
  label: string;
  pageIndex: number;
  rect: BoxRect;
};

/** One outline PdfScore draws over a page in developer mode. Not a control: taps go through to the measure underneath. */
export type DevBox = { key: string; pageIndex: number; rect: BoxRect; label: string; changed?: boolean };

/** A set of outlines drawn in one style: the measure rectangles in use ("after") or a baseline copy ("before"). */
export type DevBoxLayer = { side: "after" | "before"; boxes: DevBox[] };

export type ScoreLoopMarks = {
  startId?: string;
  endId?: string;
  rangeIds: ReadonlySet<string>;
};

/** Project played occurrences back onto the parts of the score they share on paper. */
export function scoreLoopMarks(
  timeline: ReadonlyArray<MeasureOccurrence>,
  startBeat: number | null,
  endBeat: number | null,
): ScoreLoopMarks | null {
  if (startBeat === null && endBeat === null) return null;

  const startId = startBeat === null ? undefined : timeline.find(
    (measure) => measure.startBeat <= startBeat && startBeat < measure.endBeat,
  )?.printedMeasureId;
  const endId = endBeat === null ? undefined : timeline.find(
    (measure) => measure.startBeat < endBeat && endBeat <= measure.endBeat,
  )?.printedMeasureId;
  const rangeIds = new Set<string>();
  if (startBeat !== null && endBeat !== null && startBeat < endBeat) {
    for (const measure of timeline) {
      if (measure.endBeat > startBeat && measure.startBeat < endBeat) rangeIds.add(measure.printedMeasureId);
    }
  }
  return { startId, endId, rangeIds };
}

export function loopMeasureAttributes(marks: ScoreLoopMarks | null | undefined, ids: string[]) {
  if (!marks) return {};
  return {
    "data-loop-start": marks.startId !== undefined && ids.includes(marks.startId) ? "A" : undefined,
    "data-loop-end": marks.endId !== undefined && ids.includes(marks.endId) ? "B" : undefined,
    "data-loop-range": ids.some((id) => marks.rangeIds.has(id)) ? "true" : undefined,
  };
}

/**
 * Where a measure lies on its page. --page-before and --page-after are how much of the page is left and right of it, in
 * percent of its own width, as its A and B (player-panels.css) are placed.
 */
export function measureBoxStyle({ x, y, width, height }: BoxRect) {
  const ofWidth = (part: number) => `${width > 0 ? Math.max(0, part / width) * 100 : 0}%`;
  return {
    left: `${x * 100}%`, top: `${y * 100}%`, width: `${width * 100}%`, height: `${height * 100}%`,
    "--page-before": ofWidth(x), "--page-after": ofWidth(1 - x - width),
  };
}

/** Each measure id's printed number, from the first time the timeline plays it. */
export function printedNumbers(timeline: Array<{ printedMeasureId: string; printedNumber: number }>): Record<string, number> {
  const numberOf: Record<string, number> = {};
  for (const occurrence of timeline) numberOf[occurrence.printedMeasureId] ??= occurrence.printedNumber;
  return numberOf;
}

/** "弱起小節" for a pickup measure (printed number 0), "第 N 小節" otherwise. */
export const measureLabel = (printedNumber: number): string => (
  printedNumber === 0 ? "弱起小節" : `第 ${printedNumber} 小節`
);

/** "12" for one measure, "12–15" for a range. */
export const rangeLabel = (first: number, last: number): string => (first === last ? String(first) : `${first}–${last}`);

/**
 * The boxes for the player's measure rectangles. `numberOf` gives each measure id its printed number (from the
 * timeline); a measure missing from it counts on from its box's first number.
 */
export function measureBoxes(rects: MeasureRect[], numberOf: Record<string, number> = {}): MeasureBox[] {
  const seen = new Map<number, number>();
  return rects.map((measure) => {
    const ids = measure.printedMeasureIds?.length ? measure.printedMeasureIds : [measure.printedMeasureId];
    const numbers = ids.map((id, index) => numberOf[id] ?? measure.printedNumber + index);
    const keys = numbers.map((number) => {
      const count = (seen.get(number) ?? 0) + 1;
      seen.set(number, count);
      return count === 1 ? String(number) : `${number}#${count}`;
    });
    return {
      key: keys[0],
      ids,
      numbers,
      keys,
      label: rangeLabel(numbers[0], numbers[numbers.length - 1]),
      pageIndex: measure.pageIndex,
      rect: measure.rect,
    };
  });
}
