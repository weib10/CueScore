/**
 * Pure helpers for manual page turning, touch swipe detection, half-page look-ahead, and continuous-mode
 * system-aware auto-follow. No React or DOM globals so every rule can be unit-tested directly.
 */
import type { MeasureOccurrence, MeasureRect } from "./testSong";

export type PageTurnCommand = {
  seq: number;
  direction: "prev" | "next";
} | null;

export type SwipeDirection = "prev" | "next" | null;

export type SwipeStart = {
  pointerId: number;
  x: number;
  y: number;
  time: number;
};

export type SwipeEnd = {
  x: number;
  y: number;
  time: number;
};

export const SWIPE_MIN_DISTANCE = 48;
export const SWIPE_FAST_DISTANCE = 80;
export const SWIPE_DIRECTION_RATIO = 1.4;
export const SWIPE_MAX_DURATION_MS = 700;

/**
 * Only whole-page mode with multiple pages at 100% zoom enables horizontal touch swiping.
 * Zoomed pages need horizontal panning instead.
 */
export function canSwipePage(options: {
  displayMode: "page" | "continuous";
  pageCount: number;
  zoom?: number;
  pageNumber?: number;
}): boolean {
  return (
    options.displayMode === "page"
    && options.pageNumber === undefined
    && options.pageCount > 1
    && (options.zoom === undefined || options.zoom === 100)
  );
}

/**
 * Strictly accept primary finger touch only. Pen input is reserved for future annotation
 * tools, and mouse drags must never accidentally flip pages.
 */
export function shouldTrackSwipePointer(event: {
  pointerType?: string;
  isPrimary?: boolean;
}): boolean {
  return event.pointerType === "touch" && event.isPrimary !== false;
}

/**
 * Classify a completed single-finger touch gesture as next/previous page turn or null.
 * Left swipe (dx < 0) advances to the next page; right swipe (dx > 0) returns to previous.
 */
export function detectPageSwipe(start: SwipeStart, end: SwipeEnd): SwipeDirection {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dt = end.time - start.time;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dt)) return null;
  if (absX < SWIPE_MIN_DISTANCE) return null;
  if (absX <= absY * SWIPE_DIRECTION_RATIO) return null;
  if (dt < 0) return null;
  if (dt > SWIPE_MAX_DURATION_MS && absX <= SWIPE_FAST_DISTANCE) return null;
  return dx < 0 ? "next" : "prev";
}

export type ScoreSystem = {
  pageIndex: number;
  systemIndex: number;
  key: string;
  /** Normalized top/bottom coordinates (0..1) within the page. */
  top: number;
  bottom: number;
  measureIds: string[];
};

const measureIdsOf = (measure: MeasureRect): string[] => (
  measure.printedMeasureIds ?? [measure.printedMeasureId]
);

/**
 * Group measures on a single page into horizontal systems (staff lines) based on vertical overlap.
 * Two boxes belong to the same system when their Y centers are within 60% of the shorter box's
 * height or their vertical overlap exceeds 40% of the shorter box's height.
 */
export function groupMeasuresIntoSystems(
  measures: ReadonlyArray<MeasureRect>,
  pageIndex: number,
): ScoreSystem[] {
  const pageMeasures = measures
    .filter((measure) => measure.pageIndex === pageIndex && measure.rect.height > 0)
    .slice()
    .sort((left, right) => {
      const leftCenter = left.rect.y + left.rect.height / 2;
      const rightCenter = right.rect.y + right.rect.height / 2;
      if (Math.abs(leftCenter - rightCenter) > 0.0001) return leftCenter - rightCenter;
      return left.rect.x - right.rect.x;
    });

  const groups: Array<{
    top: number;
    bottom: number;
    avgHeight: number;
    count: number;
    items: MeasureRect[];
  }> = [];

  for (const measure of pageMeasures) {
    const mTop = measure.rect.y;
    const mBottom = measure.rect.y + measure.rect.height;
    const mHeight = measure.rect.height;
    const mCenter = mTop + mHeight / 2;

    let match: (typeof groups)[number] | undefined;
    for (const group of groups) {
      const gCenter = (group.top + group.bottom) / 2;
      const gHeight = Math.max(group.avgHeight, group.bottom - group.top);
      const minH = Math.min(mHeight, gHeight);
      if (minH <= 0) continue;
      const overlap = Math.min(mBottom, group.bottom) - Math.max(mTop, group.top);
      const centerDist = Math.abs(mCenter - gCenter);
      if (centerDist < minH * 0.6 || overlap > minH * 0.4) {
        match = group;
        break;
      }
    }

    if (match) {
      match.top = Math.min(match.top, mTop);
      match.bottom = Math.max(match.bottom, mBottom);
      match.avgHeight = (match.avgHeight * match.count + mHeight) / (match.count + 1);
      match.count += 1;
      match.items.push(measure);
    } else {
      groups.push({
        top: mTop,
        bottom: mBottom,
        avgHeight: mHeight,
        count: 1,
        items: [measure],
      });
    }
  }

  return groups
    .sort((left, right) => left.top - right.top)
    .map((group, systemIndex) => {
      const measureIds: string[] = [];
      for (const item of group.items.slice().sort((left, right) => left.rect.x - right.rect.x)) {
        for (const id of measureIdsOf(item)) {
          if (!measureIds.includes(id)) measureIds.push(id);
        }
      }
      return {
        pageIndex,
        systemIndex,
        key: `${pageIndex}:${systemIndex}`,
        top: group.top,
        bottom: group.bottom,
        measureIds,
      };
    });
}

export function findSystemForMeasure(
  measures: ReadonlyArray<MeasureRect>,
  measureId: string,
): ScoreSystem | null {
  const active = measures.find((measure) => measureIdsOf(measure).includes(measureId));
  if (!active) return null;
  const systems = groupMeasuresIntoSystems(measures, active.pageIndex);
  return systems.find((system) => system.measureIds.includes(measureId)) ?? null;
}

export const FOLLOW_SAFE_TOP_RATIO = 0.08;
export const FOLLOW_SAFE_BOTTOM_RATIO = 0.55;
export const FOLLOW_TARGET_TOP_RATIO = 0.28;
export const FOLLOW_SAFE_SIDE_RATIO = 0.10;

/**
 * Compute the next vertical scrollTop for continuous auto-follow using a deadzone in the upper
 * half of the viewport and placing out-of-zone systems near the upper third (28%) so roughly
 * two-thirds of the viewport stays available for reading ahead. Returns null when no scroll is needed.
 */
export function computeVerticalFollowTarget(params: {
  currentScrollTop: number;
  systemTop: number;
  systemBottom: number;
  viewTop: number;
  viewHeight: number;
  maxScrollTop: number;
}): number | null {
  const { currentScrollTop, systemTop, systemBottom, viewTop, viewHeight, maxScrollTop } = params;
  if (viewHeight <= 0 || maxScrollTop <= 0) return null;
  const relTop = systemTop - viewTop;
  const relBottom = systemBottom - viewTop;
  const inSafeZone = (
    relTop >= viewHeight * FOLLOW_SAFE_TOP_RATIO
    && relBottom <= viewHeight * FOLLOW_SAFE_BOTTOM_RATIO
  );
  if (inSafeZone) return null;
  const wanted = currentScrollTop + relTop - viewHeight * FOLLOW_TARGET_TOP_RATIO;
  const clamped = Math.min(Math.max(0, wanted), Math.max(0, maxScrollTop));
  return Math.abs(clamped - currentScrollTop) < 1 ? null : clamped;
}

/**
 * Compute the next horizontal scrollLeft only when the active measure approaches or leaves the
 * left/right edges (10% margin), avoiding constant sideways wobbling while zoomed.
 */
export function computeHorizontalFollowTarget(params: {
  currentScrollLeft: number;
  boxLeft: number;
  boxRight: number;
  viewLeft: number;
  viewWidth: number;
  maxScrollLeft: number;
}): number | null {
  const { currentScrollLeft, boxLeft, boxRight, viewLeft, viewWidth, maxScrollLeft } = params;
  if (viewWidth <= 0 || maxScrollLeft <= 0) return null;
  const relLeft = boxLeft - viewLeft;
  const relRight = boxRight - viewLeft;
  const margin = viewWidth * FOLLOW_SAFE_SIDE_RATIO;
  if (relLeft >= margin && relRight <= viewWidth - margin) return null;
  const boxWidth = boxRight - boxLeft;
  const wanted = currentScrollLeft + relLeft - (viewWidth - boxWidth) / 2;
  const clamped = Math.min(Math.max(0, wanted), Math.max(0, maxScrollLeft));
  return Math.abs(clamped - currentScrollLeft) < 1 ? null : clamped;
}

/** The upper part of `pageIndex` shown over the upper part of the page being played. */
export type HalfPageTurn = {
  pageIndex: number;
  /** Where the current page takes over again (0..1 of the page height), in white space above the systems still being played. */
  split: number;
  /** How far down the upcoming page is drawn (<= split), in white space of its own; from there to `split` stays blank. */
  revealTo: number;
  /** The lower edge of the upcoming page where no straight line passes between its marks: corners from left to right. */
  edge?: PagePoint[];
};

/** A place on a page, 0..1 of its width and height. */
export type PagePoint = { x: number; y: number };

/** A stretch of a page (0..1 of its height), from `from` down to `to`. */
export type PageSpan = { from: number; to: number };

/** Which page to show early and between which systems it may be split; placeHalfPageTurn finds the white space there. */
export type HalfPagePlan = {
  /** The same for the same pages and gaps, so a new measure does not look for the white space again. */
  key: string;
  fromPage: number;
  pageIndex: number;
  /** Between systems of the current page, best first: above its last two systems, else above its last three. */
  currentGaps: PageSpan[];
  /** Under each system of the upcoming page from the one played next on; the last runs to the foot of the page. */
  upcomingGaps: PageSpan[];
};

/** A page with this many systems or fewer turns whole: half of it would show too little of either page. */
export const HALF_TURN_MAX_WHOLE_SYSTEMS = 3;
/** Measure boxes have some room above and below the staff: look for white space this share of a box into them too. */
const GAP_REACH = 0.2;

type PlaybackLoop = { startBeat: number; endBeat: number } | null;

/** The occurrence played after `index`, or -1 at the end: the next one, or the loop's first at its end. */
function nextPlayed(timeline: ReadonlyArray<MeasureOccurrence>, index: number, loop?: PlaybackLoop): number {
  const next = index + 1;
  if (loop && (next >= timeline.length || timeline[next].startBeat >= loop.endBeat - 1e-6)) {
    return timeline.findIndex((item) => loop.startBeat >= item.startBeat && loop.startBeat < item.endBeat);
  }
  return next < timeline.length ? next : -1;
}

/** The next time this measure is played, for a tap on a page shown early: that page is what comes next, not the last time through. */
export function nextOccurrenceOf(
  timeline: ReadonlyArray<MeasureOccurrence>,
  currentIndex: number,
  measure: MeasureRect | undefined,
  loop?: PlaybackLoop,
): MeasureOccurrence | undefined {
  if (!measure) return undefined;
  const ids = measureIdsOf(measure);
  let index = currentIndex;
  for (let step = 0; step < timeline.length; step += 1) {
    index = nextPlayed(timeline, index, loop);
    if (index < 0) return undefined;
    if (ids.includes(timeline[index].printedMeasureId)) return timeline[index];
  }
  return undefined;
}

function gapBetween(upper: ScoreSystem, lower: ScoreSystem): PageSpan {
  return {
    from: upper.bottom - (upper.bottom - upper.top) * GAP_REACH,
    to: lower.top + (lower.bottom - lower.top) * GAP_REACH,
  };
}

/**
 * Whether the upcoming page can already show above the last systems of the current one.
 * It follows the order the measures are played in (repeats, D.S., A-B loop), and only turns when playback stays
 * in the last two systems until it leaves the page: a repeat back to the top of this page still needs that top.
 */
export function planHalfPageTurn({ timeline, measures, currentIndex, loop }: {
  timeline: ReadonlyArray<MeasureOccurrence>;
  measures: ReadonlyArray<MeasureRect>;
  currentIndex: number;
  loop?: PlaybackLoop;
}): HalfPagePlan | null {
  const rectAt = (index: number) => {
    const id = timeline[index]?.printedMeasureId;
    return id === undefined ? undefined : measures.find((measure) => measureIdsOf(measure).includes(id));
  };
  const current = rectAt(currentIndex);
  if (!current) return null;
  const systems = groupMeasuresIntoSystems(measures, current.pageIndex);
  if (systems.length <= HALF_TURN_MAX_WHOLE_SYSTEMS) return null;
  const lastTwo = systems.slice(-2);
  const inLastTwo = (measure: MeasureRect) => (
    lastTwo.some((system) => system.measureIds.includes(measure.printedMeasureId))
  );
  if (!inLastTwo(current)) return null;

  let target: MeasureRect | undefined;
  let index = currentIndex;
  for (let step = 0; step < timeline.length && !target; step += 1) {
    index = nextPlayed(timeline, index, loop);
    // Back where it started: the loop never leaves these systems.
    if (index < 0 || index === currentIndex) return null;
    const next = rectAt(index);
    if (!next) continue;
    if (next.pageIndex !== current.pageIndex) target = next;
    else if (!inLastTwo(next)) return null;
  }
  if (!target) return null;

  const upcoming = groupMeasuresIntoSystems(measures, target.pageIndex);
  const targetId = target.printedMeasureId;
  const targetSystem = upcoming.findIndex((system) => system.measureIds.includes(targetId));
  if (targetSystem < 0) return null;
  const inUpperHalf = target.rect.y + target.rect.height <= 0.5 || targetSystem < upcoming.length / 2;
  if (!inUpperHalf) return null;

  const count = systems.length;
  const currentGaps = [gapBetween(systems[count - 3], systems[count - 2]), gapBetween(systems[count - 4], systems[count - 3])];
  const upcomingGaps = upcoming.slice(targetSystem).map((system, offset) => {
    const below = upcoming[targetSystem + offset + 1];
    return below ? gapBetween(system, below) : { from: system.bottom - (system.bottom - system.top) * GAP_REACH, to: 1 };
  });
  return {
    key: JSON.stringify([current.pageIndex, target.pageIndex, currentGaps, upcomingGaps]),
    fromPage: current.pageIndex,
    pageIndex: target.pageIndex,
    currentGaps,
    upcomingGaps,
  };
}

/** White space thinner than this share of the page height is a chink between two marks, not a place to split. */
const MIN_WHITE_SPAN = 0.0016;
/** White space both pages share at one height, wide enough for one line to serve both without touching a mark. */
const COMFORTABLE_ROOM = 0.005;
/** On the page being played, marks up to this far down a gap (0..1) belong to the system over it: dynamics, slurs. */
const UPPER_MARKS_TO = 0.3;
/** A white stretch this thin (0..1 of its gap) with marks close under it does not tell which system those belong to. */
const THIN_SPAN = 0.1;

/** The plan that comes into force later on the page being played, so its pictures can be read before it is needed. */
export function nextHalfPageTurn(options: Parameters<typeof planHalfPageTurn>[0]): HalfPagePlan | null {
  const { timeline, measures, currentIndex, loop } = options;
  const pageAt = (index: number) => {
    const id = timeline[index].printedMeasureId;
    return measures.find((measure) => measureIdsOf(measure).includes(id))?.pageIndex;
  };
  const page = timeline[currentIndex] && pageAt(currentIndex);
  for (let index = currentIndex; page !== undefined && index < timeline.length && pageAt(index) === page; index += 1) {
    if (loop && index > currentIndex && timeline[index].startBeat >= loop.endBeat - 1e-6) return null;
    const plan = planHalfPageTurn({ ...options, currentIndex: index });
    if (plan) return plan;
  }
  return null;
}

/** The white stretches among pixel rows `firstRow`, `firstRow + 1`, …, given how much ink each has. */
export function whiteSpans(inkOfRow: ArrayLike<number>, firstRow: number, pageRows: number): PageSpan[] {
  const spans: PageSpan[] = [];
  let start = -1;
  for (let row = 0; row <= inkOfRow.length; row += 1) {
    if (row < inkOfRow.length && inkOfRow[row] === 0) {
      if (start < 0) start = row;
    } else if (start >= 0) {
      if (row - start >= Math.max(3, pageRows * MIN_WHITE_SPAN)) {
        spans.push({ from: (firstRow + start) / pageRows, to: (firstRow + row) / pageRows });
      }
      start = -1;
    }
  }
  return spans;
}

const middleOf = (span: PageSpan): number => (span.from + span.to) / 2;

/** Halfway down the marks between two white stretches (0..1 of the gap), or where the marks start that run on into the next system. */
function marksUnder(spans: ReadonlyArray<PageSpan>, index: number, gap: PageSpan): number {
  const next = spans[index + 1];
  const at = next ? (spans[index].to + next.from) / 2 : spans[index].to;
  return (at - gap.from) / (gap.to - gap.from);
}

/**
 * The white stretch over everything that belongs to the system under `gap`: a sign of the system being played must
 * not go missing, and one of the hidden system over it must not stay behind as if it were for this one.
 */
function whiteOverPlayed(spans: ReadonlyArray<PageSpan>, gap: PageSpan): PageSpan | undefined {
  const index = spans.findIndex((_, at) => at === spans.length - 1 || marksUnder(spans, at, gap) >= UPPER_MARKS_TO);
  const span = spans[index];
  if (!span) return undefined;
  const thin = span.to - span.from < (gap.to - gap.from) * THIN_SPAN;
  return thin && span.to < middleOf(gap) ? undefined : span;
}

/** The white stretch under the marks of the system over `gap`, on the page shown early. */
export function whiteUnderUpcoming(spans: ReadonlyArray<PageSpan>, gap: PageSpan): PageSpan | undefined {
  return spans.find((_, at) => marksUnder(spans, at, gap) >= 0.5) ?? spans[spans.length - 1];
}

/**
 * Where to split so that neither page has a note, sign or word cut through; null when there is no such place and the
 * page turns whole. `whiteIn` gives the white stretches within a part of a page, top to bottom; `edgeIn` a stepped way
 * through a part that has none.
 */
export function placeHalfPageTurn(
  plan: HalfPagePlan,
  whiteIn: (pageIndex: number, part: PageSpan) => ReadonlyArray<PageSpan>,
  edgeIn: (pageIndex: number, part: PageSpan) => PagePoint[] | null = () => null,
): HalfPageTurn | null {
  for (const gap of plan.currentGaps) {
    const here = whiteOverPlayed(whiteIn(plan.fromPage, gap), gap);
    if (!here) continue;
    // As many systems of the upcoming page as fit.
    for (let index = plan.upcomingGaps.length - 1; index >= 0; index -= 1) {
      const part = plan.upcomingGaps[index];
      if (part.from >= here.to) continue;
      const spans = whiteIn(plan.pageIndex, part);
      const isFoot = index === plan.upcomingGaps.length - 1;
      const there = isFoot ? spans.filter((span) => span.from < here.to).pop() : whiteUnderUpcoming(spans, part);
      if (!there) {
        const edge = edgeIn(plan.pageIndex, part);
        const revealTo = edge ? Math.max(...edge.map((point) => point.y)) : 1;
        if (!edge || revealTo + MIN_WHITE_SPAN > here.to) continue;
        return { pageIndex: plan.pageIndex, split: Math.max(middleOf(here), revealTo), revealTo, edge };
      }
      const shared = { from: Math.max(here.from, there.from), to: Math.min(here.to, there.to) };
      const room = shared.to - shared.from;
      const oneLine = { pageIndex: plan.pageIndex, split: middleOf(shared), revealTo: middleOf(shared) };
      if (room >= COMFORTABLE_ROOM) return oneLine;
      if (middleOf(there) < middleOf(here)) {
        return { pageIndex: plan.pageIndex, split: middleOf(here), revealTo: middleOf(there) };
      }
      if (room >= MIN_WHITE_SPAN) return oneLine;
    }
  }
  return null;
}
