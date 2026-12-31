import type { LayoutMode } from "./useLayoutMode";

/** The score sizes the iPad and phone drawer offers, in percent of the size the page has at 100%. */
export const ZOOM_LEVELS = [75, 100, 125, 150] as const;
export type ScoreZoom = (typeof ZOOM_LEVELS)[number];
export const DEFAULT_ZOOM: ScoreZoom = 100;

/** One value per device (not per song): the size a person needs depends on the screen. */
export const zoomStorageKey = "score-zoom";

/** The level a stored or typed value stands for; anything that is not one of ZOOM_LEVELS is 100. */
export function parseZoom(value: unknown): ScoreZoom {
  const number = typeof value === "string" ? Number(value) : value;
  return ZOOM_LEVELS.find((level) => level === number) ?? DEFAULT_ZOOM;
}

/** The desktop has no zoom control, so a size saved on this browser by another layout never applies there. */
export function effectiveZoom(zoom: ScoreZoom, layout: LayoutMode): ScoreZoom {
  return layout === "desktop" ? DEFAULT_ZOOM : zoom;
}

type ZoomStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): ZoomStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // storage blocked (private mode, cookies off)
  }
}

export function readStoredZoom(storage: ZoomStorage | null = defaultStorage()): ScoreZoom {
  try {
    return parseZoom(storage?.getItem(zoomStorageKey));
  } catch {
    return DEFAULT_ZOOM;
  }
}

export function writeStoredZoom(zoom: ScoreZoom, storage: ZoomStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(zoomStorageKey, String(zoom));
  } catch { /* the size still applies for this visit */ }
}

/**
 * The data-score-zoom value the stylesheet keys on: absent at 100%, so the score's own
 * styles are exactly the ones it had before zoom existed.
 */
export function zoomAttribute(zoom: ScoreZoom): string | undefined {
  return zoom === DEFAULT_ZOOM ? undefined : String(zoom);
}

/** Most pixels one PDF canvas may have (iOS Safari refuses canvases past about 16.7 million). */
export const MAX_CANVAS_PIXELS = 12_000_000;

/**
 * pdf.js scale that renders a page at `cssWidth` CSS pixels times the device pixel ratio, held
 * to `maxPixels` so a zoomed page on a high-density screen cannot exceed what the browser allows.
 */
export function pdfRenderScale(
  cssWidth: number, devicePixelRatio: number, pageWidth: number, pageHeight: number, maxPixels = MAX_CANVAS_PIXELS,
): number {
  const wanted = (cssWidth * devicePixelRatio) / pageWidth;
  const pixels = pageWidth * pageHeight * wanted * wanted;
  return pixels > maxPixels ? wanted * Math.sqrt(maxPixels / pixels) : wanted;
}

export type RenderLedger = {
  /**
   * A render is about to run at `key`: the version number of this attempt, or null when there is nothing to do
   * because (when `dedupe`) a render at this size is already made or under way.
   */
  start: (key: string, dedupe: boolean) => number | null;
  /** True while no newer attempt has started: only the newest attempt may touch the canvas. */
  current: (version: number) => boolean;
  /** The attempt drew its canvas at `key`. */
  finish: (version: number, key: string) => void;
  /** The attempt is over, drawn or not (failed, cancelled, or superseded). */
  settle: (version: number) => void;
};

/**
 * What a PDF page remembers about its renders, so a size is skipped only when it is really done or under way.
 * A size counts as rendered only after the render has succeeded, and as under way only until it ends, so a
 * failed or cancelled render is tried again the next time the page box reports that size (a render that
 * fails once must not leave a blank canvas for good). Starting at another size forgets the old one: the
 * canvas is about to be replaced.
 */
export function createRenderLedger(): RenderLedger {
  let version = 0;
  let rendered = "";
  let underWay = "";
  return {
    start(key, dedupe) {
      if (dedupe && (key === rendered || key === underWay)) return null;
      rendered = "";
      underWay = key;
      version += 1;
      return version;
    },
    current: (attempt) => attempt === version,
    finish(attempt, key) {
      if (attempt !== version) return;
      rendered = key;
      underWay = "";
    },
    settle(attempt) {
      if (attempt === version) underWay = "";
    },
  };
}

/**
 * The scroll offset that puts the middle of a box (start, size, in viewport coordinates) at the middle of a scroll
 * area (viewStart, viewSize), kept inside what the area can scroll. `current` is the area's present offset.
 */
export function centredScrollOffset(
  current: number, boxStart: number, boxSize: number, viewStart: number, viewSize: number, maxScroll: number,
): number {
  const wanted = current + (boxStart - viewStart) - (viewSize - boxSize) / 2;
  return Math.min(Math.max(0, wanted), Math.max(0, maxScroll));
}

/**
 * How far the page must scroll (positive: down) for a box (top, bottom, in window coordinates) to be wholly in
 * a window `windowHeight` tall: 0 when it already is, else the smallest move, or its top at the window's top
 * when it is taller than the window.
 */
export function pageScrollToShow(top: number, bottom: number, windowHeight: number): number {
  if (bottom - top > windowHeight) return top;
  if (top < 0) return top;
  if (bottom > windowHeight) return bottom - windowHeight;
  return 0;
}

/**
 * Centre a measure in the score area; once zoomed in, sideways as well, because the page can be wider than the screen.
 * Only the score area (.score-viewport) scrolls. scrollIntoView would scroll every ancestor too, and the workspace
 * around it is clipped but still scrollable by script: it would slide the closed drawer into view.
 * The desktop layout is the exception: narrower than 900px it is one page that scrolls as a whole, and the score
 * can be out of the window when the person has scrolled down to the cards, so there the page also scrolls, the least
 * it takes to bring the score area back into the window. The iPad and phone layouts never scroll the page.
 */
export function scrollMeasureIntoView(target: Element, zoom?: number, behavior: "smooth" | "instant" = "smooth"): void {
  const viewport = typeof target.closest === "function" ? target.closest<HTMLElement>(".score-viewport") : null;
  if (!viewport) {
    target.scrollIntoView({ block: "center", behavior, ...(zoom !== undefined && zoom !== 100 ? { inline: "center" } : {}) });
    return;
  }
  const area = viewport.getBoundingClientRect();
  const box = target.getBoundingClientRect();
  const top = centredScrollOffset(
    viewport.scrollTop, box.top, box.height, area.top + viewport.clientTop, viewport.clientHeight, viewport.scrollHeight - viewport.clientHeight,
  );
  const left = zoom !== undefined && zoom !== 100
    ? centredScrollOffset(
      viewport.scrollLeft, box.left, box.width, area.left + viewport.clientLeft, viewport.clientWidth, viewport.scrollWidth - viewport.clientWidth,
    )
    : viewport.scrollLeft;
  viewport.scrollTo({ top, left, behavior });
  if (viewport.closest?.("[data-layout]")?.getAttribute("data-layout") === "desktop" && typeof window !== "undefined") {
    const shown = viewport.getBoundingClientRect();
    const move = pageScrollToShow(shown.top, shown.bottom, window.innerHeight);
    if (move !== 0) window.scrollBy({ top: move, behavior });
  }
}

/**
 * Find the contiguous [startIndex, endIndex] and [startBeat, endBeat] span in 	imeline
 * for the active printed box (orderedPrintedIds).
 * Expands across consecutive occurrences only while progressing strictly forward in box order
 * (so shared multi-measure rest boxes sweep smoothly even across A2 -> B1 visit counts, while
 * a 1-bar repeat A1 -> A2 keeps each pass independent).
 */
export function measureOccurrenceSpan(
  timeline: ReadonlyArray<{ printedMeasureId: string; startBeat: number; endBeat: number }>,
  currentIndex: number,
  orderedPrintedIds: ReadonlyArray<string>,
): { startIndex: number; endIndex: number; startBeat: number; endBeat: number } {
  const current = timeline[currentIndex];
  if (!current) return { startIndex: 0, endIndex: 0, startBeat: 0, endBeat: 1 };
  let startIndex = currentIndex;
  let endIndex = currentIndex;
  if (orderedPrintedIds.length > 1) {
    const posById = new Map<string, number>();
    for (let i = 0; i < orderedPrintedIds.length; i += 1) {
      if (!posById.has(orderedPrintedIds[i])) posById.set(orderedPrintedIds[i], i);
    }
    let leftPos = posById.get(current.printedMeasureId);
    let rightPos = leftPos;
    while (leftPos !== undefined && startIndex > 0) {
      const prevPos = posById.get(timeline[startIndex - 1].printedMeasureId);
      if (prevPos === undefined || prevPos >= leftPos) break;
      startIndex -= 1;
      leftPos = prevPos;
    }
    while (rightPos !== undefined && endIndex + 1 < timeline.length) {
      const nextPos = posById.get(timeline[endIndex + 1].printedMeasureId);
      if (nextPos === undefined || nextPos <= rightPos) break;
      endIndex += 1;
      rightPos = nextPos;
    }
  }
  return {
    startIndex,
    endIndex,
    startBeat: timeline[startIndex]?.startBeat ?? current.startBeat,
    endBeat: timeline[endIndex]?.endBeat ?? current.endBeat,
  };
}
