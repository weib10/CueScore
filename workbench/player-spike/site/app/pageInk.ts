import { whiteSpans, type PageSpan } from "./pageTurn";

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

/**
 * The white stretches of a page picture within `part`, read from its pixels: measure boxes know where the staves
 * are, not the signs and words between them. Empty when the picture cannot be read.
 */
export function whiteOnPage(image: HTMLImageElement, part: PageSpan): PageSpan[] {
  const pageRows = image.naturalHeight;
  const left = Math.round(image.naturalWidth * EDGE);
  const width = image.naturalWidth - 2 * left;
  const firstRow = Math.max(0, Math.floor(part.from * pageRows));
  const height = Math.min(pageRows, Math.ceil(part.to * pageRows)) - firstRow;
  if (width <= 0 || height <= 0) return [];
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return [];
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, left, firstRow, width, height, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    return whiteSpans(inkOfRows(data, width, height), firstRow, pageRows);
  } catch {
    return [];
  }
}
