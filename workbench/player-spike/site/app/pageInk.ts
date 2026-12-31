import { whiteSpans, type PagePoint, type PageSpan } from "./pageTurn";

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

/** Ink that hangs together, as a box of pixels (`right` and `bottom` are past its end) and the columns' own top and bottom rows. */
type Mark = { left: number; right: number; top: number; bottom: number; tops: Map<number, number>; bottoms: Map<number, number> };

/** Fewer dark pixels than this in one piece are dust. */
const DUST_PIXELS = 12;

/** The pieces of ink among the pixels, touching at a side or a corner. */
function marksIn(data: Uint8ClampedArray, width: number, height: number): Mark[] {
  const isInk = (at: number) => data[at * 4] * 0.299 + data[at * 4 + 1] * 0.587 + data[at * 4 + 2] * 0.114 < INK_BELOW;
  const seen = new Uint8Array(width * height);
  const marks: Mark[] = [];
  for (let start = 0; start < seen.length; start += 1) {
    if (seen[start] || !isInk(start)) continue;
    const mark: Mark = { left: width, right: 0, top: height, bottom: 0, tops: new Map(), bottoms: new Map() };
    const open = [start];
    seen[start] = 1;
    let pixels = 0;
    for (let at = open.pop(); at !== undefined; at = open.pop()) {
      const column = at % width;
      const row = (at - column) / width;
      pixels += 1;
      mark.left = Math.min(mark.left, column);
      mark.right = Math.max(mark.right, column + 1);
      mark.top = Math.min(mark.top, row);
      mark.bottom = Math.max(mark.bottom, row + 1);
      mark.tops.set(column, Math.min(mark.tops.get(column) ?? height, row));
      mark.bottoms.set(column, Math.max(mark.bottoms.get(column) ?? 0, row + 1));
      for (let y = Math.max(0, row - 1); y <= Math.min(height - 1, row + 1); y += 1) {
        for (let x = Math.max(0, column - 1); x <= Math.min(width - 1, column + 1); x += 1) {
          const next = y * width + x;
          if (!seen[next] && isInk(next)) {
            seen[next] = 1;
            open.push(next);
          }
        }
      }
    }
    if (pixels >= DUST_PIXELS) marks.push(mark);
  }
  return marks;
}

/** Letters of one word stand this close (0..1 of the width) and belong to one system together. */
const WORD_GAP = 1 / 90;
/** And share this much (0..1) of the taller one's height: a full stop does not tie its word to the number under it. */
const SAME_LINE = 0.4;
/** When a mark is this nearly as far from one system as from the other (0..1), it does not tell whose it is. */
const ALIKE = 0.7;
/** Or this few rows nearer: squeezed between the two. */
const ALIKE_ROWS = 4;

/** The rows between `upper` and `lower` where one stands over the other; Infinity where they are not in one column. */
function rowsBetween(upper: Mark, lower: Mark): number {
  let rows = Infinity;
  for (let column = Math.max(upper.left, lower.left); column < Math.min(upper.right, lower.right); column += 1) {
    const from = upper.bottoms.get(column);
    const to = lower.tops.get(column);
    if (from !== undefined && to !== undefined) rows = Math.min(rows, Math.max(0, to - from));
  }
  return rows;
}

/**
 * Whether each mark belongs to the system above: what runs on into a system does, and a mark between them goes with
 * the one it is nearer to, counting the marks already known to be that system's. Null when it cannot be told.
 */
function belongAbove(marks: ReadonlyArray<Mark>, width: number, height: number): boolean[] | null {
  if (marks.some((mark) => mark.top === 0 && mark.bottom === height)) return null;
  const words: Mark[][] = [];
  const known = new Map<Mark, boolean>();
  for (const mark of marks) {
    if (mark.top === 0 || mark.bottom === height) {
      known.set(mark, mark.top === 0);
      continue;
    }
    const besides = (other: Mark) => (
      Math.max(mark.left, other.left) - Math.min(mark.right, other.right) <= width * WORD_GAP
      && Math.min(mark.bottom, other.bottom) - Math.max(mark.top, other.top) > Math.max(mark.bottom - mark.top, other.bottom - other.top) * SAME_LINE
    );
    const joined = words.filter((word) => word.some(besides));
    for (const word of joined) words.splice(words.indexOf(word), 1);
    words.push([mark, ...joined.flat()]);
  }
  // The nearest first: an accent under its note, then the dynamic under the accent.
  while (words.length > 0) {
    const placed = words.map((word) => {
      let up = Math.min(...word.map((mark) => mark.top));
      let down = height - Math.max(...word.map((mark) => mark.bottom));
      for (const [other, above] of known) {
        for (const mark of word) {
          if (above) up = Math.min(up, rowsBetween(other, mark));
          else down = Math.min(down, rowsBetween(mark, other));
        }
      }
      return { word, up, down };
    }).sort((one, other) => Math.min(one.up, one.down) - Math.min(other.up, other.down));
    const next = placed.find(({ up, down }) => Math.min(up, down) <= Math.max(up, down) * ALIKE && Math.abs(up - down) >= ALIKE_ROWS);
    if (!next) return null;
    // A number can stand right under the word over it: nearer, yet on the other system's side.
    const middle = (Math.min(...next.word.map((mark) => mark.top)) + Math.max(...next.word.map((mark) => mark.bottom))) / 2 / height;
    if (next.up < next.down !== middle < 0.5) return null;
    for (const mark of next.word) known.set(mark, next.up < next.down);
    words.splice(words.indexOf(next.word), 1);
  }
  return marks.map((mark) => known.get(mark) === true);
}

/** How wide a stretch the stepped edge looks at at a time, and how far it stays from the marks. */
const STEP_SHARE = 1 / 60;
const STEP_CLEAR = 3;
/** The fewest white rows the edge passes through. */
const STEP_ROWS = 2;

/**
 * A stepped way from left to right through pixels where no row is white all across: a dynamic of the system above can
 * hang lower than a boxed number of the one below stands, at another place along the line. Rows count from the top of
 * the pixels; null when the marks of the two systems leave no way, or do not tell whose they are.
 */
export function stepsThrough(data: Uint8ClampedArray, width: number, height: number): Array<{ from: number; to: number; row: number }> | null {
  const marks = marksIn(data, width, height);
  const above = belongAbove(marks, width, height);
  if (!above) return null;
  const step = Math.max(8, Math.round(width * STEP_SHARE));
  const steps: Array<{ from: number; to: number; top: number; bottom: number }> = [];
  let before: PageSpan | null = null;
  for (let from = 0; from < width; from += step) {
    const to = Math.min(width, from + step);
    const white: PageSpan = { from: 0, to: height };
    marks.forEach((mark, index) => {
      for (let column = Math.max(mark.left, from - STEP_CLEAR); column < Math.min(mark.right, to + STEP_CLEAR); column += 1) {
        if (above[index]) white.from = Math.max(white.from, mark.bottoms.get(column) ?? 0);
        else white.to = Math.min(white.to, mark.tops.get(column) ?? height);
      }
    });
    // The edge turns at the border of two stretches, on rows that are white in both.
    if (white.to - white.from < STEP_ROWS || (before && Math.min(before.to, white.to) - Math.max(before.from, white.from) < STEP_ROWS)) return null;
    before = white;
    const last = steps[steps.length - 1];
    const top = Math.max(last?.top ?? 0, white.from);
    const bottom = Math.min(last?.bottom ?? height, white.to);
    if (last && bottom - top >= STEP_ROWS) Object.assign(last, { to, top, bottom });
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
