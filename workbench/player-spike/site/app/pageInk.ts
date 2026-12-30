import { whiteSpans, type PageSpan } from "./pageTurn";

/** Darker than this (0..255) counts as ink. */
const INK_BELOW = 150;
/** The outer edge of a scan is often a dark strip; nothing is printed there. */
const EDGE = 0.02;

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
    const ink = new Uint32Array(height);
    for (let row = 0, at = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1, at += 4) {
        if (data[at] * 0.299 + data[at + 1] * 0.587 + data[at + 2] * 0.114 < INK_BELOW) ink[row] += 1;
      }
    }
    return whiteSpans(ink, firstRow, pageRows);
  } catch {
    return [];
  }
}
