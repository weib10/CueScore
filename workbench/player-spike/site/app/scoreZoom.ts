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
