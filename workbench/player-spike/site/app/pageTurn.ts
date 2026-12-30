/**
 * Pure helpers for manual page turning, touch swipe detection, and continuous-mode
 * system-aware auto-follow. No React or DOM globals so every rule can be unit-tested directly.
 */
import type { MeasureRect } from "./testSong";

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
