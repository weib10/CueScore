import { rangeLabel, type BoxRect, type DevBoxLayer, type MeasureBox } from "./measureBoxes";
import type { MeasureRect } from "./testSong";

/**
 * The baseline developer mode compares a song with, read by the library when the song is opened: copies saved next
 * to the song's files (measure-map.before.json, clarinet3.before.musicxml). "none": the song has neither copy;
 * "error": a copy is there but could not be read. When ready: the baseline's measure rectangles and the timeline
 * that numbers them, worked out the way the player works out its own, and the baseline MusicXML if that copy exists.
 */
export type DevBaseline =
  | { state: "none" }
  | { state: "error" }
  | { state: "ready"; rects: MeasureRect[]; timeline: Array<{ printedMeasureId: string; printedNumber: number }>; musicXml: string | null };

/** Which boxes developer mode draws when a baseline exists: the current ones, the baseline's, or both. */
export type CompareView = "after" | "before" | "both";

/**
 * How far, in page fractions, an edge of a measure rectangle may move before the measure counts as moved:
 * about 5 px on a page drawn 1200 px wide. Smaller moves are rounding between two exports of the same map.
 */
export const MOVE_TOLERANCE = 0.004;

/**
 * One measure that differs from the baseline. `key` matches measures across the two versions (see
 * MeasureBox.keys). `id` is the measure id in the score shown now, when it has the measure; the pages say where
 * it is on each side. XML changes carry no page: they come from the MusicXML alone.
 */
export type MeasureChange = {
  key: string;
  number: number;
  kind: "moved" | "page" | "added" | "removed" | "changed";
  id?: string;
  afterPage?: number;
  beforePage?: number;
};

/** A run of changed measures with consecutive numbers, listed as one entry ("12–15"); choosing it goes to `first`. */
export type ChangeRange = { label: string; keys: string[]; first: MeasureChange };

type Placed = { key: string; number: number; id: string; pageIndex: number; rect: BoxRect };

/** Each measure of the boxes on its own, with the rectangle it is drawn in (shared rectangles repeat). */
function placedMeasures(boxes: MeasureBox[]): Map<string, Placed> {
  const placed = new Map<string, Placed>();
  for (const box of boxes) {
    box.keys.forEach((key, index) => {
      placed.set(key, { key, number: box.numbers[index], id: box.ids[index], pageIndex: box.pageIndex, rect: box.rect });
    });
  }
  return placed;
}

const moved = (a: BoxRect, b: BoxRect, tolerance: number): boolean => (
  Math.abs(a.x - b.x) > tolerance
  || Math.abs(a.y - b.y) > tolerance
  || Math.abs(a.x + a.width - (b.x + b.width)) > tolerance
  || Math.abs(a.y + a.height - (b.y + b.height)) > tolerance
);

const byNumber = (a: MeasureChange, b: MeasureChange): number => a.number - b.number || a.key.localeCompare(b.key, "en", { numeric: true });

/**
 * The measures whose rectangle differs between the boxes in use (`after`) and the baseline's (`before`): drawn on
 * another page, moved past the tolerance on any edge, or present on one side only. Sorted by measure number.
 */
export function compareMeasureBoxes(after: MeasureBox[], before: MeasureBox[], tolerance = MOVE_TOLERANCE): MeasureChange[] {
  const now = placedMeasures(after);
  const then = placedMeasures(before);
  const changes: MeasureChange[] = [];
  for (const measure of now.values()) {
    const old = then.get(measure.key);
    const base = { key: measure.key, number: measure.number, id: measure.id, afterPage: measure.pageIndex };
    if (!old) changes.push({ ...base, kind: "added" });
    else if (old.pageIndex !== measure.pageIndex) changes.push({ ...base, kind: "page", beforePage: old.pageIndex });
    else if (moved(measure.rect, old.rect, tolerance)) changes.push({ ...base, kind: "moved", beforePage: old.pageIndex });
  }
  for (const old of then.values()) {
    if (!now.has(old.key)) changes.push({ key: old.key, number: old.number, kind: "removed", beforePage: old.pageIndex });
  }
  return changes.sort(byNumber).map(({ key, number, kind, id, afterPage, beforePage }) => ({
    key, number, kind, ...(id === undefined ? {} : { id }), ...(afterPage === undefined ? {} : { afterPage }),
    ...(beforePage === undefined ? {} : { beforePage }),
  }));
}

/** The changes as entries for a compact list: runs of consecutive (or repeated) numbers become one range. */
export function changeRanges(changes: MeasureChange[]): ChangeRange[] {
  const sorted = [...changes].sort(byNumber);
  const ranges: MeasureChange[][] = [];
  for (const change of sorted) {
    const run = ranges[ranges.length - 1];
    if (run && change.number - run[run.length - 1].number <= 1) run.push(change);
    else ranges.push([change]);
  }
  return ranges.map((run) => ({
    label: rangeLabel(run[0].number, run[run.length - 1].number),
    keys: run.map((change) => change.key),
    first: run[0],
  }));
}

type XmlMeasure = { key: string; number: number; content: string };

/**
 * The measures of the first part of a MusicXML score, each with its content as written, whitespace between tags
 * dropped so a re-indented file compares equal. A measure is numbered the way the player numbers it
 * (portable-src/songParser.ts): its trimmed number attribute, or its 1-based position in the part when there is
 * none; the number is that label as a number when it is one, the position otherwise ("X1" and "12a" are not
 * numbers). Keys are those numbers as the boxes write them (measureBoxes.ts), with "#2"… for a number that comes
 * again, so a change here finds the box of the same measure. They agree as long as the measure map and this
 * MusicXML list the same measures in the same order; a map made for another MusicXML, or hand-edited numbers,
 * can number a measure differently. A self-closing measure is an empty one. A plain text scan, enough for the
 * MusicXML the player itself reads.
 */
function xmlMeasures(xml: string): XmlMeasure[] {
  const part = /<part(?=[\s>])[^>]*>([\s\S]*?)<\/part>/.exec(xml)?.[1] ?? "";
  const seen = new Map<number, number>();
  const measures: XmlMeasure[] = [];
  for (const match of part.matchAll(/<measure(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/measure>)/g)) {
    const position = measures.length + 1;
    const attribute = /\bnumber\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(match[1]);
    const label = (attribute?.[1] ?? attribute?.[2] ?? "").trim() || String(position);
    const written = Number(label);
    const number = Number.isFinite(written) ? written : position;
    const count = (seen.get(number) ?? 0) + 1;
    seen.set(number, count);
    measures.push({
      key: count === 1 ? String(number) : `${number}#${count}`,
      number,
      content: `${match[1].trim()}>${(match[2] ?? "").replace(/>\s+</g, "><").trim()}`,
    });
  }
  return measures;
}

/** The measures whose MusicXML differs from the baseline's, or that only one side has. Sorted by measure number. */
export function compareMusicXml(afterXml: string, beforeXml: string): MeasureChange[] {
  const now = xmlMeasures(afterXml);
  const then = new Map(xmlMeasures(beforeXml).map((measure) => [measure.key, measure]));
  const nowKeys = new Set(now.map((measure) => measure.key));
  const changes: MeasureChange[] = [];
  for (const measure of now) {
    const old = then.get(measure.key);
    if (!old) changes.push({ key: measure.key, number: measure.number, kind: "added" });
    else if (old.content !== measure.content) changes.push({ key: measure.key, number: measure.number, kind: "changed" });
  }
  for (const old of then.values()) {
    if (!nowKeys.has(old.key)) changes.push({ key: old.key, number: old.number, kind: "removed" });
  }
  return changes.sort(byNumber);
}

/**
 * The outline layers to draw for `view`: the baseline's ("before", drawn first) and the current boxes ("after").
 * A box is marked changed when any measure in it is in `changes`. Without a baseline only the current boxes are drawn.
 */
export function compareBoxLayers(after: MeasureBox[], before: MeasureBox[] | null, changes: MeasureChange[], view: CompareView): DevBoxLayer[] {
  const changed = new Set(changes.map((change) => change.key));
  const layer = (side: "after" | "before", boxes: MeasureBox[]): DevBoxLayer => ({
    side,
    boxes: boxes.map(({ key, pageIndex, rect, label, keys }) => ({ key, pageIndex, rect, label, changed: keys.some((one) => changed.has(one)) })),
  });
  if (!before || view === "after") return [layer("after", after)];
  if (view === "before") return [layer("before", before)];
  return [layer("before", before), layer("after", after)];
}

/**
 * Where choosing a change goes: the id of that measure in the score shown now; for a measure only the baseline has,
 * the first measure now on the page the baseline had it on. null when neither exists.
 */
export function jumpTarget(change: MeasureChange, after: MeasureBox[], before: MeasureBox[] | null): string | null {
  for (const box of after) {
    const index = box.keys.indexOf(change.key);
    if (index >= 0) return box.ids[index];
  }
  const page = change.beforePage ?? before?.find((box) => box.keys.includes(change.key))?.pageIndex;
  if (page === undefined) return null;
  return after.find((box) => box.pageIndex === page)?.ids[0] ?? null;
}
