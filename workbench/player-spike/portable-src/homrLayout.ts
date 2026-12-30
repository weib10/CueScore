export type OmrMeasureMap = {
  schemaVersion: number;
  source?: string;
  pages: Array<{ pageIndex: number; width: number; height: number }>;
  measures: Array<{
    pageIndex: number;
    noteStops?: Array<{
      beat: number;
      x: number;
      span?: number;
      glyphs: Array<{
        pitch: string | null; voice: string; alter: number; duration: number;
        x: number; y: number; width: number; height: number; path: string;
      }>;
    }>;
    sequenceIndex: number;
    rect: { x: number; y: number; width: number; height: number };
  }>;
};

export type HomrSystemHeader = {
  sequenceIndex: number;
  keyFifths: number;
  hasTimeSignature: boolean;
};

export type HomrMeasureContent = {
  /** Matches the map rectangle's sequenceIndex. */
  sequenceIndex: number;
  /**
   * Duration in quarters at each engraved horizontal position: chord members
   * collapse onto the slot their base note opened, rests occupy one of their
   * own. Order is irrelevant to the weight model.
   */
  slotQuarters: number[];
  /** The position prints as one wide multi-measure rest symbol. */
  multiRest: boolean;
};

export type HomrContentSource = {
  layoutVisible: boolean;
  slotQuarters: number[];
  multiRest: boolean;
};

/**
 * Engraved stand-in for a multi-measure rest's H-bar, in the same sqrt scale
 * as note slots (a whole note contributes 2). Tunable; real barline detection
 * should eventually calibrate it.
 */
export const MULTIREST_SLOT_SQRT = 3;

/** Engraving compresses long values, so cap a slot's duration before the sqrt. */
const MAX_SLOT_QUARTERS = 4;

/** Repeated rectangles are exact copies; the tolerance absorbs JSON round-trips. */
const SLOT_RECT_TOLERANCE = 1e-6;

/**
 * A rebuild that keeps homr's staff boxes keeps their geometry too, so a
 * suffixed source such as `homr-staff-boxes+multirest-expanded` needs the same
 * header reservation. Unrelated recognizers stay untouched.
 */
const isHomrStaffBoxMap = (map: OmrMeasureMap): boolean => (
  Boolean(map)
  && map.schemaVersion === 1
  && (map.source === "homr-staff-boxes" || (map.source?.startsWith("homr-staff-boxes+") ?? false))
);

/**
 * homr v1 maps spread note-count weights over an entire staff, including its
 * clef. Reserve the non-playing header BEFORE distributing those weights.
 * Moving only the first rectangle's left edge fails when that rectangle is
 * narrower than the clef and also leaves every later measure shifted.
 *
 * The five-line staff height comes from the saved homr boxes and page size.
 * Header widths are conservative engraving-space estimates, not detected
 * symbol positions; the rest of the map remains a measure-level estimate.
 * Adapt in memory so existing songs need neither OMR nor a library rewrite.
 */
export function homrMusicRects(
  map: OmrMeasureMap,
  headers: HomrSystemHeader[],
): OmrMeasureMap["measures"] {
  const measures = Array.isArray(map?.measures) ? map.measures : [];
  const pages = Array.isArray(map?.pages) ? map.pages : [];
  if (!isHomrStaffBoxMap(map) || pages.length === 0 || measures.length === 0) return measures;

  const headerByIndex = new Map(headers.map((header) => [header.sequenceIndex, header]));
  const systems = new Map<string, number[]>();
  measures.forEach((measure, index) => {
    if (!measure?.rect) return;
    // The saved boxes define the rows on their own. A rebuilt part can lose
    // MusicXML's new-page/new-system markers, and the parsed page and row then
    // agree with neither the page nor the band a rectangle actually sits on.
    const key = `${measure.pageIndex}:${measure.rect.y}:${measure.rect.height}`;
    const indices = systems.get(key) ?? [];
    indices.push(index);
    systems.set(key, indices);
  });

  const result = [...measures];
  for (const indices of systems.values()) {
    indices.sort((a, b) => measures[a].rect.x - measures[b].rect.x);
    const first = measures[indices[0]];
    const page = pages.find((item) => item?.pageIndex === first.pageIndex);
    if (!page || !Number.isFinite(page.width) || !Number.isFinite(page.height)
      || page.width <= 0 || page.height <= 0) continue;
    if (indices.some((index) => {
      const rect = measures[index]?.rect;
      if (!rect) return true;
      const { x, y, width, height } = rect;
      return ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0
        || width <= 0 || height <= 0 || x + width > 1.000001;
    })) continue;

    const left = first.rect.x;
    const last = measures[indices[indices.length - 1]];
    const right = last.rect.x + last.rect.width;
    const span = right - left;
    const header = headerByIndex.get(first.sequenceIndex);
    if (!header) continue;
    const fifths = Number.isFinite(header.keyFifths) ? Math.min(7, Math.abs(header.keyFifths)) : 0;
    // server.build_homr_measure_map pads the staff band by .8 on each side:
    // undo 2.6x padding, convert height fractions to width fractions, /4 spaces.
    const staffSpace = first.rect.height / 2.6 * page.height / page.width / 4;
    const headerSpaces = 5 + fifths + (header.hasTimeSignature ? 2.5 : 0);
    const inset = staffSpace * headerSpaces;
    if (!Number.isFinite(inset) || inset <= 0 || inset >= span / 2) continue;

    const musicLeft = left + inset;
    const musicScale = (span - inset) / span;
    for (const index of indices) {
      const measure = measures[index];
      result[index] = {
        ...measure,
        rect: {
          ...measure.rect,
          x: musicLeft + (measure.rect.x - left) * musicScale,
          width: measure.rect.width * musicScale,
        },
      };
    }
  }
  return result;
}

/**
 * Pair parsed measures with map rectangles the same way
 * `attachMeasureIdentities` does, but carry engraving content instead of ids:
 * with one rectangle per measure the pairing is 1:1, otherwise hidden measures
 * fold into the rectangle their multi-measure rest prints. A rectangle whose
 * printed symbol covers several sounding measures is a multi-measure rest by
 * construction, whether or not the MusicXML kept its `<multiple-rest>` marker.
 */
export function homrMeasureContents(
  measures: HomrContentSource[],
  rectCount: number,
): HomrMeasureContent[] {
  const oneRectPerMeasure = rectCount === measures.length;
  const contents: HomrMeasureContent[] = [];
  let current: HomrMeasureContent | undefined;
  for (const measure of measures) {
    if (oneRectPerMeasure || measure.layoutVisible || !current) {
      current = {
        sequenceIndex: contents.length,
        slotQuarters: [...measure.slotQuarters],
        multiRest: measure.multiRest,
      };
      contents.push(current);
    } else {
      current.multiRest = true;
    }
  }
  return contents;
}

const slotSqrtFor = (
  members: HomrMeasureContent[],
): number => {
  if (members.length > 1 || members.some((member) => member.multiRest)) {
    return MULTIREST_SLOT_SQRT;
  }
  const value = members[0].slotQuarters.reduce((sum, quarters) => (
    Number.isFinite(quarters) && quarters > 0
      ? sum + Math.sqrt(Math.min(MAX_SLOT_QUARTERS, quarters))
      : sum
  ), 0);
  return Number.isFinite(value) && value > 0 ? value : 1;
};

/**
 * homr reports no barline positions, so a system's width is split between its
 * printed measures by estimated weights. The saved maps count `<note>`
 * elements, which overweights chords (every member counts) and dense rhythms
 * (eight eighths are nowhere near 8x a whole note's width) and underweights
 * multi-measure rests. Redistribute in memory with the empirically better
 * model: each printed slot gets 0.5 x an even share plus 0.5 x its share of
 * `sum(sqrt(quarters))` over engraved positions, multi-measure rests a flat
 * `MULTIREST_SLOT_SQRT`, empty measures 1.
 *
 * Composable with (and applied after) `homrMusicRects`: every system keeps
 * its left and right bounds, only the interior split moves. Consecutive
 * rectangles that are identical form one printed slot - that is how an
 * expanded multi-measure rest shares its symbol's rectangle - and every
 * member of the slot receives the same recomputed rectangle. A system whose
 * rectangles have no matching content keeps its saved split.
 */
export function homrWeightedRects(
  map: OmrMeasureMap,
  rects: OmrMeasureMap["measures"],
  contents: HomrMeasureContent[],
): OmrMeasureMap["measures"] {
  if (!isHomrStaffBoxMap(map) || !Array.isArray(rects) || rects.length === 0) return Array.isArray(rects) ? rects : [];

  const contentByIndex = new Map(contents.map((content) => [content.sequenceIndex, content]));
  const systems = new Map<string, number[]>();
  rects.forEach((measure, index) => {
    if (!measure?.rect) return;
    const key = `${measure.pageIndex}:${measure.rect.y}:${measure.rect.height}`;
    const indices = systems.get(key) ?? [];
    indices.push(index);
    systems.set(key, indices);
  });

  const result = [...rects];
  for (const indices of systems.values()) {
    indices.sort((a, b) => (
      rects[a].rect.x - rects[b].rect.x || rects[a].sequenceIndex - rects[b].sequenceIndex
    ));
    if (indices.some((index) => {
      const { x, y, width, height } = rects[index].rect;
      return ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0
        || width <= 0 || height <= 0 || x + width > 1.000001;
    })) continue;

    // Sorting by x makes an expanded rest's identical copies adjacent, so one
    // pass groups each run of identical rectangles into a printed slot.
    const slots: number[][] = [];
    for (const index of indices) {
      const slot = slots[slots.length - 1];
      const anchor = slot ? rects[slot[0]].rect : undefined;
      const rect = rects[index].rect;
      if (anchor && Math.abs(rect.x - anchor.x) <= SLOT_RECT_TOLERANCE
        && Math.abs(rect.width - anchor.width) <= SLOT_RECT_TOLERANCE) {
        slot.push(index);
      } else {
        slots.push([index]);
      }
    }

    const slotSqrts: number[] = [];
    let missingContent = false;
    for (const slot of slots) {
      const members: HomrMeasureContent[] = [];
      for (const index of slot) {
        const content = contentByIndex.get(rects[index].sequenceIndex);
        if (!content) { missingContent = true; break; }
        members.push(content);
      }
      if (missingContent) break;
      slotSqrts.push(slotSqrtFor(members));
    }
    if (missingContent) continue;

    const total = slotSqrts.reduce((sum, value) => sum + value, 0);
    const left = rects[indices[0]].rect.x;
    const right = indices.reduce((edge, index) => (
      Math.max(edge, rects[index].rect.x + rects[index].rect.width)
    ), left);
    const span = right - left;
    if (!(total > 0) || !(span > 0)) continue;

    let x = left;
    slots.forEach((slot, slotIndex) => {
      const weight = .5 / slots.length + .5 * slotSqrts[slotIndex] / total;
      // The weights sum to exactly 1; pinning the last slot to the system's
      // right bound keeps that invariant through floating-point drift.
      const width = slotIndex === slots.length - 1 ? right - x : span * weight;
      for (const index of slot) {
        const measure = rects[index];
        result[index] = { ...measure, rect: { ...measure.rect, x, width } };
      }
      x += width;
    });
  }
  return result;
}
