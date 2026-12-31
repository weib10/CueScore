import { whiteSpans, whiteUnderUpcoming, type PagePoint, type PageSpan } from "./pageTurn";

/** Darker than this (0..255) counts as ink. */
const INK_BELOW = 150;
/** The outer edge of a scan is often a dark strip; nothing is printed there. */
const EDGE = 0.02;

/** A row with this many dark pixels or fewer is white if they are dust: not part of anything STROKE_ROWS tall. */
const DUST = 2;
const STROKE_ROWS = 5;

/** The dark pixels in each row, dust left out. The sides of a boxed number are only two a row, but they are strokes. */
export function inkOfRows(data: Uint8ClampedArray, width: number, height: number): Uint32Array {
  const ink = new Uint32Array(height);
  const stroke = new Uint8Array(height);
  // How many rows the mark at each column has come down so far, straight or slanting; one spare column on each side.
  let above = new Uint16Array(width + 2);
  let here = new Uint16Array(width + 2);
  for (let row = 0, at = 0; row < height; row += 1) {
    for (let column = 1; column <= width; column += 1, at += 4) {
      if (data[at] * 0.299 + data[at + 1] * 0.587 + data[at + 2] * 0.114 >= INK_BELOW) {
        here[column] = 0;
        continue;
      }
      ink[row] += 1;
      here[column] = 1 + Math.max(above[column - 1], above[column], above[column + 1]);
      if (here[column] >= STROKE_ROWS) stroke.fill(1, row - STROKE_ROWS + 1, row + 1);
    }
    [above, here] = [here, above];
  }
  for (let row = 0; row < height; row += 1) if (ink[row] <= DUST && !stroke[row]) ink[row] = 0;
  return ink;
}

/** The pixels of a page picture within `part`; null when the picture cannot be read. */
function readPart(image: HTMLImageElement, part: PageSpan) {
  const pageRows = image.naturalHeight;
  const left = Math.round(image.naturalWidth * EDGE);
  const width = image.naturalWidth - 2 * left;
  const firstRow = Math.max(0, Math.floor(part.from * pageRows));
  const height = Math.min(pageRows, Math.ceil(part.to * pageRows)) - firstRow;
  if (width <= 0 || height <= 0) return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, left, firstRow, width, height, 0, 0, width, height);
    return { data: context.getImageData(0, 0, width, height).data, width, height, firstRow, pageRows, left };
  } catch {
    return null;
  }
}

/**
 * The white stretches of a page picture within `part`, read from its pixels: measure boxes know where the staves
 * are, not the signs and words between them. Empty when the picture cannot be read.
 */
export function whiteOnPage(image: HTMLImageElement, part: PageSpan): PageSpan[] {
  const read = readPart(image, part);
  return read ? whiteSpans(inkOfRows(read.data, read.width, read.height), read.firstRow, read.pageRows) : [];
}

/** How wide a stretch the stepped edge looks at at a time, and how far to each side of it: that keeps it off the marks. */
const STEP_SHARE = 1 / 60;
const STEP_CLEAR = 3;

/**
 * A stepped way from left to right through pixels where no row is white all across: a dynamic of the system above can
 * hang lower than a boxed number of the one below stands, at another place along the line. Rows count from the top of
 * `part`; null when marks of both systems meet.
 */
export function stepsThrough(data: Uint8ClampedArray, width: number, height: number): Array<{ from: number; to: number; row: number }> | null {
  const step = Math.max(8, Math.round(width * STEP_SHARE));
  const steps: Array<{ from: number; to: number; top: number; bottom: number }> = [];
  let before: PageSpan | null = null;
  for (let from = 0; from < width; from += step) {
    const to = Math.min(width, from + step);
    const left = Math.max(0, from - STEP_CLEAR);
    const across = Math.min(width, to + STEP_CLEAR) - left;
    const strip = new Uint8ClampedArray(across * height * 4);
    for (let row = 0; row < height; row += 1) {
      const at = (row * width + left) * 4;
      strip.set(data.subarray(at, at + across * 4), row * across * 4);
    }
    // Rows as they are, so that spans count in pixels.
    const white = whiteUnderUpcoming(whiteSpans(inkOfRows(strip, across, height), 0, 1), { from: 0, to: height });
    if (!white) return null;
    // The edge turns at the border of two stretches, on rows that are white in both.
    if (before && Math.min(before.to, white.to) - Math.max(before.from, white.from) < STEP_CLEAR) return null;
    before = white;
    const last = steps[steps.length - 1];
    const top = Math.max(last?.top ?? 0, white.from);
    const bottom = Math.min(last?.bottom ?? height, white.to);
    if (last && bottom - top >= STEP_CLEAR) Object.assign(last, { to, top, bottom });
    else steps.push({ from, to, top: white.from, bottom: white.to });
  }
  return steps.map(({ from, to, top, bottom }) => ({ from, to, row: (top + bottom) / 2 }));
}

/** The corners of a stepped edge under the marks of the system over `part`; null when there is no such way. */
export function edgeOnPage(image: HTMLImageElement, part: PageSpan): PagePoint[] | null {
  const read = readPart(image, part);
  const steps = read && stepsThrough(read.data, read.width, read.height);
  if (!read || !steps) return null;
  return steps.flatMap(({ from, to, row }, index) => {
    const y = (read.firstRow + row) / read.pageRows;
    return [
      { x: index === 0 ? 0 : (read.left + from) / image.naturalWidth, y },
      { x: index === steps.length - 1 ? 1 : (read.left + to) / image.naturalWidth, y },
    ];
  });
}
