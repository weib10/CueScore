import { rangeLabel } from "./measureBoxes";
import type { MeasureOccurrence } from "./testSong";

/** How far back "this measure sounds wrong" reaches: noticing it and pressing the button takes a few seconds. */
const JUST_HEARD_MS = 8_000;

/**
 * The measures that have just sounded, for 「這小節怪怪的」: when it is pressed, the playhead is already further, back
 * at the start of a loop, or stopped.
 *
 * Time is playing time, so a pause uses none of the eight seconds. The player tells it about every frame, not only
 * about a new measure: a page in the background draws none, and the last measure it drew has not sounded since.
 */
export function createHeardMeasures() {
  let heard: Array<{ measure: MeasureOccurrence; until: number }> = [];
  let playedMs = 0;
  let toldAt = 0;
  return {
    /** The score starts to play, for the first time or after a pause. */
    start(now: number): void {
      toldAt = now;
    },
    /** The score is playing and this measure sounds. */
    sounding(measure: MeasureOccurrence, now: number): void {
      playedMs += now - toldAt;
      toldAt = now;
      const last = heard[heard.length - 1];
      if (last?.measure === measure) last.until = playedMs;
      else heard.push({ measure, until: playedMs });
    },
    /** The person put the playhead somewhere else: what sounded before is no longer what they mean. */
    moved(): void {
      heard = [];
    },
    /** What sounded in the last eight seconds, each measure once, in the order heard; `current` if nothing has since the last move. */
    justHeard(current: MeasureOccurrence): MeasureOccurrence[] {
      const recent = heard.filter(({ until }) => until > playedMs - JUST_HEARD_MS);
      if (!recent.length) return [current];
      const once = [...new Map(recent.map(({ measure }) => [measure.printedMeasureId, measure])).values()];
      // A short loop heard all the way round has no first measure: 「第 12–13 小節」, not 「第 13、12 小節」.
      return once.length < recent.length ? once.sort((left, right) => left.startBeat - right.startBeat) : once;
    },
  };
}

/** 「第 50–53 小節」, or 「第 14–16、12 小節」 where the playing jumped. */
export function measuresText(numbers: number[]): string {
  const runs: Array<{ first: number; last: number }> = [];
  for (const number of numbers) {
    const run = runs[runs.length - 1];
    if (run && (number === run.last || number === run.last + 1)) run.last = number;
    else runs.push({ first: number, last: number });
  }
  return `第 ${runs.map(({ first, last }) => rangeLabel(first, last)).join("、")} 小節`;
}
