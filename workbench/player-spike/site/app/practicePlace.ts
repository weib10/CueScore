import type { MeasureOccurrence } from "./testSong";

/**
 * The last practice of a song on this device, kept as practice-place:<songId>: when, which puts the song first in its
 * group of the library, and where, which is where the player opens it again. The tempo, the volumes and the page mode
 * are in practice-settings:<songId>.
 */
export type PracticePlace = {
  version: 1;
  /** Epoch ms. */
  playedAt: number;
  /** The measures of the score it was written for (scoreShape): the measure means nothing in another. */
  shape: string;
  occurrenceId: string;
};

type PlaceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** localStorage, or null where there is none or reading it throws (blocked storage). */
export function deviceStorage(): PlaceStorage | null {
  try { return typeof window !== "undefined" ? window.localStorage ?? null : null; } catch { return null; }
}

const placeKey = (songId: string) => `practice-place:${songId}`;
/** Whether songs open at the measure practised last, for every song on this device: "0" is off, anything else on. */
const openAtLastKey = "open-at-last-measure";

export function readOpenAtLast(storage: PlaceStorage | null): boolean {
  try { return storage?.getItem(openAtLastKey) !== "0"; } catch { return true; }
}

export function writeOpenAtLast(storage: PlaceStorage | null, on: boolean): void {
  try { storage?.setItem(openAtLastKey, on ? "1" : "0"); } catch { /* the choice still applies for this visit */ }
}

/**
 * The played measures as one short text: their numbers and where each begins and ends. A corrected pitch leaves it
 * as it was; a measure added, removed, repeated or made longer changes it.
 */
export function scoreShape(timeline: readonly MeasureOccurrence[]): string {
  let hash = 0x811c9dc5;
  for (const { printedNumber, startBeat, endBeat } of timeline) {
    for (const char of `${printedNumber}:${startBeat.toFixed(3)}:${endBeat.toFixed(3)};`) {
      hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
    }
  }
  return `${timeline.length}-${(hash >>> 0).toString(16)}`;
}

export function readPracticePlace(storage: PlaceStorage | null, songId: string): PracticePlace | null {
  try {
    const value = JSON.parse(storage?.getItem(placeKey(songId)) ?? "null") as Partial<PracticePlace> | null;
    if (value?.version !== 1 || typeof value.playedAt !== "number" || !Number.isFinite(value.playedAt)) return null;
    if (typeof value.shape !== "string" || typeof value.occurrenceId !== "string") return null;
    return value as PracticePlace;
  } catch {
    return null;
  }
}

export function writePracticePlace(storage: PlaceStorage | null, songId: string, place: PracticePlace): void {
  try { storage?.setItem(placeKey(songId), JSON.stringify(place)); } catch { /* storage blocked or full: practice goes on */ }
}

export function forgetPracticePlace(storage: PlaceStorage | null, songId: string): void {
  try { storage?.removeItem(placeKey(songId)); } catch { /* nothing was kept either */ }
}

/** The beat to open the song at: its start, unless it was left in an earlier measure than the last of this same score. */
export function openingBeat(place: PracticePlace | null, timeline: readonly MeasureOccurrence[]): number {
  if (!place || place.shape !== scoreShape(timeline)) return 0;
  const index = timeline.findIndex((item) => item.occurrenceId === place.occurrenceId);
  return index > 0 && index < timeline.length - 1 ? timeline[index].startBeat : 0;
}
