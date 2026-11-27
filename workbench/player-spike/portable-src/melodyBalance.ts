import type { MeasureOccurrence, NoteEvent } from "../site/app/testSong";

const noLeader = "";

const clamp = (value: number, minimum = 0, maximum = 1): number => (
  Math.max(minimum, Math.min(maximum, value))
);

function partPrior(event: NoteEvent): number {
  if (event.instrumentFamily === "percussion") return Number.NEGATIVE_INFINITY;
  const name = (event.partName ?? "").toLocaleLowerCase();
  let score = event.instrumentFamily === "voice" ? .3
    : event.instrumentFamily === "woodwind" ? .18
    : event.instrumentFamily === "strings" ? .12
    : event.instrumentFamily === "brass" ? .1
    : event.instrumentFamily === "keyboard" ? .03
    : 0;

  if (/solo|principal|主奏|獨奏/.test(name)) score += .34;
  if (/(?:1st|first|第\s*一|第\s*1|\b1\b)/.test(name)) score += .18;
  if (/(?:2nd|second|第\s*二|第\s*2|\b2\b)/.test(name)) score -= .08;
  if (/(?:3rd|third|第\s*三|第\s*3|\b3\b)/.test(name)) score -= .15;

  if (/flute|長笛|oboe|雙簧/.test(name)) score += .1;
  if (/clarinet|單簧|sax|薩克斯|trumpet|cornet|小號/.test(name)) score += .08;
  if (/euphonium|baritone|上低音/.test(name)) score += .04;
  if (/piccolo|短笛/.test(name)) score -= .08;
  if (/bassoon|低音管/.test(name)) score -= .12;
  if (/bass trombone|tuba|低音號|electric bass|double bass|contrabass|貝斯/.test(name)) score -= .32;
  return score;
}

function unionDuration(events: NoteEvent[], startBeat: number, endBeat: number): number {
  const ranges = events
    .map((event) => [Math.max(startBeat, event.startBeat), Math.min(endBeat, event.startBeat + event.durationBeats)] as const)
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cursorStart = ranges[0]?.[0] ?? 0;
  let cursorEnd = ranges[0]?.[1] ?? 0;
  for (const [start, end] of ranges.slice(1)) {
    if (start <= cursorEnd + .01) cursorEnd = Math.max(cursorEnd, end);
    else {
      total += cursorEnd - cursorStart;
      cursorStart = start;
      cursorEnd = end;
    }
  }
  return total + Math.max(0, cursorEnd - cursorStart);
}

function melodicScore(events: NoteEvent[], startBeat: number, endBeat: number): number {
  if (!events.length) return Number.NEGATIVE_INFINITY;
  const prior = partPrior(events[0]);
  if (!Number.isFinite(prior)) return prior;

  const span = Math.max(.25, endBeat - startBeat);
  const onsetGroups = new Map<number, NoteEvent[]>();
  for (const event of events) {
    const onset = Math.round(event.startBeat * 20) / 20;
    const group = onsetGroups.get(onset) ?? [];
    group.push(event);
    onsetGroups.set(onset, group);
  }
  const line = Array.from(onsetGroups.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, notes]) => Math.max(...notes.map((note) => note.midi)));
  const intervals = line.slice(1).map((pitch, index) => Math.abs(pitch - line[index]));
  const movingRatio = intervals.length ? intervals.filter((interval) => interval > 0).length / intervals.length : 0;
  const singableRatio = intervals.length ? intervals.filter((interval) => interval > 0 && interval <= 7).length / intervals.length : 0;
  const uniquePitches = new Set(line).size;
  const onsetCount = onsetGroups.size;
  const monophonicity = onsetCount / Math.max(onsetCount, events.length);
  const coverage = clamp(unionDuration(events, startBeat, endBeat) / span);
  const averageVelocity = events.reduce((sum, event) => sum + event.velocity, 0) / events.length;
  const averagePitch = events.reduce((sum, event) => sum + event.midi, 0) / events.length;
  const averageDuration = events.reduce((sum, event) => sum + event.durationBeats, 0) / events.length;
  const onsetRate = onsetCount / span;

  let score = prior;
  score += monophonicity * .32;
  score += coverage * .2;
  score += clamp((averageVelocity - .28) / .55) * .15;
  score += clamp((averagePitch - 45) / 42) * .1;
  score += clamp((onsetCount - 1) / 5) * .13;
  score += clamp((uniquePitches - 1) / 4) * .12;
  score += movingRatio * .12 + singableRatio * .14;
  score += averageDuration >= .18 && averageDuration <= 2.5 ? .1 : 0;
  if (onsetRate > 3.2) score -= clamp((onsetRate - 3.2) / 3) * .18;
  if (onsetCount === 1 && uniquePitches === 1) score -= .2;
  return score;
}

/**
 * Pick one likely foreground part per printed-measure occurrence. A small
 * Viterbi-style switch cost keeps the result phrase-like instead of changing
 * leader on every isolated note. The function mutates only ensembleGain and
 * returns the chosen part ids for diagnostics/tests.
 */
export function applyAutomaticMelodyBalance(
  events: NoteEvent[],
  timeline: MeasureOccurrence[],
): Array<string | null> {
  for (const event of events) event.ensembleGain = 1;
  if (!events.length || !timeline.length) return timeline.map(() => null);

  const emissions = timeline.map((occurrence) => {
    const grouped = new Map<string, NoteEvent[]>();
    for (const event of events) {
      if (!event.partId || event.startBeat >= occurrence.endBeat || event.startBeat + event.durationBeats <= occurrence.startBeat) continue;
      const group = grouped.get(event.partId) ?? [];
      group.push(event);
      grouped.set(event.partId, group);
    }
    return new Map(Array.from(grouped, ([partId, partEvents]) => [
      partId,
      melodicScore(partEvents, occurrence.startBeat, occurrence.endBeat),
    ]));
  });

  let previous = new Map<string, number>([[noLeader, 0]]);
  const backPointers: Array<Map<string, string>> = [];
  for (const measureScores of emissions) {
    const states = [noLeader, ...Array.from(measureScores.keys())];
    const current = new Map<string, number>();
    const pointers = new Map<string, string>();
    for (const state of states) {
      const emission = state === noLeader ? .72 : measureScores.get(state) ?? Number.NEGATIVE_INFINITY;
      let bestScore = Number.NEGATIVE_INFINITY;
      let bestPrevious = noLeader;
      for (const [previousState, previousScore] of previous) {
        const changed = previousState !== state;
        const switchCost = !changed ? 0 : previousState === noLeader || state === noLeader ? .09 : .24;
        const candidate = previousScore - switchCost;
        if (candidate > bestScore) {
          bestScore = candidate;
          bestPrevious = previousState;
        }
      }
      current.set(state, bestScore + emission);
      pointers.set(state, bestPrevious);
    }
    previous = current;
    backPointers.push(pointers);
  }

  let state = Array.from(previous).sort((a, b) => b[1] - a[1])[0]?.[0] ?? noLeader;
  const leaders = new Array<string>(timeline.length).fill(noLeader);
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    leaders[index] = state;
    state = backPointers[index].get(state) ?? noLeader;
  }

  timeline.forEach((occurrence, index) => {
    const leader = leaders[index];
    if (!leader) return;
    for (const event of events) {
      if (event.partId === leader && event.startBeat >= occurrence.startBeat && event.startBeat < occurrence.endBeat) {
        event.ensembleGain = 1.38;
      }
    }
  });
  return leaders.map((leader) => leader || null);
}

