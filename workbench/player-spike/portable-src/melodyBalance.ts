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
  const count = events.length;
  if (!count) return 0;

  // Fast path: events are already ordered by clamped start (common case from songParser).
  let sorted = true;
  let prevStart = Number.NEGATIVE_INFINITY;
  let total = 0;
  let cursorStart = 0;
  let cursorEnd = 0;
  let hasRange = false;

  for (let i = 0; i < count; i += 1) {
    const event = events[i];
    const start = event.startBeat > startBeat ? event.startBeat : startBeat;
    const rawEnd = event.startBeat + event.durationBeats;
    const end = rawEnd < endBeat ? rawEnd : endBeat;
    if (end <= start) continue;
    if (start < prevStart) {
      sorted = false;
      break;
    }
    prevStart = start;
    if (!hasRange) {
      cursorStart = start;
      cursorEnd = end;
      hasRange = true;
    } else if (start <= cursorEnd + .01) {
      if (end > cursorEnd) cursorEnd = end;
    } else {
      total += cursorEnd - cursorStart;
      cursorStart = start;
      cursorEnd = end;
    }
  }
  if (sorted) {
    return hasRange ? total + Math.max(0, cursorEnd - cursorStart) : 0;
  }

  // Fallback for unsorted events.
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < count; i += 1) {
    const event = events[i];
    const start = Math.max(startBeat, event.startBeat);
    const end = Math.min(endBeat, event.startBeat + event.durationBeats);
    if (end > start) ranges.push([start, end]);
  }
  if (!ranges.length) return 0;
  ranges.sort((a, b) => a[0] - b[0]);
  total = 0;
  cursorStart = ranges[0][0];
  cursorEnd = ranges[0][1];
  for (let i = 1; i < ranges.length; i += 1) {
    const start = ranges[i][0];
    const end = ranges[i][1];
    if (start <= cursorEnd + .01) cursorEnd = Math.max(cursorEnd, end);
    else {
      total += cursorEnd - cursorStart;
      cursorStart = start;
      cursorEnd = end;
    }
  }
  return total + Math.max(0, cursorEnd - cursorStart);
}

function countUniqueNumbers(values: number[]): number {
  const len = values.length;
  if (len <= 1) return len;
  if (len <= 16) {
    let unique = 0;
    for (let i = 0; i < len; i += 1) {
      const value = values[i];
      let seen = false;
      for (let j = 0; j < i; j += 1) {
        if (values[j] === value) {
          seen = true;
          break;
        }
      }
      if (!seen) unique += 1;
    }
    return unique;
  }
  return new Set(values).size;
}

function cachedPartPrior(event: NoteEvent, priorCache: Map<string, number>): number {
  const key = `${event.instrumentFamily ?? ""}\0${event.partName ?? ""}`;
  const cached = priorCache.get(key);
  if (cached !== undefined) return cached;
  const computed = partPrior(event);
  priorCache.set(key, computed);
  return computed;
}

function melodicScore(
  events: NoteEvent[],
  startBeat: number,
  endBeat: number,
  priorCache: Map<string, number>,
): number {
  const count = events.length;
  if (!count) return Number.NEGATIVE_INFINITY;
  const prior = cachedPartPrior(events[0], priorCache);
  if (!Number.isFinite(prior)) return prior;

  const span = Math.max(.25, endBeat - startBeat);
  let velocitySum = 0;
  let pitchSum = 0;
  let durationSum = 0;

  // Fast path: build sorted onset-max-midi line directly when onsets are non-decreasing.
  let line: number[] = [];
  let onsetsSorted = true;
  let lastOnset = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const event = events[i];
    velocitySum += event.velocity;
    pitchSum += event.midi;
    durationSum += event.durationBeats;
    if (onsetsSorted) {
      const onset = Math.round(event.startBeat * 20) / 20;
      if (onset < lastOnset) {
        onsetsSorted = false;
      } else if (onset === lastOnset) {
        const tailIdx = line.length - 1;
        if (event.midi > line[tailIdx]) line[tailIdx] = event.midi;
      } else {
        line.push(event.midi);
        lastOnset = onset;
      }
    }
  }
  if (!onsetsSorted) {
    const onsetMaxMidi = new Map<number, number>();
    for (let i = 0; i < count; i += 1) {
      const event = events[i];
      const onset = Math.round(event.startBeat * 20) / 20;
      const prev = onsetMaxMidi.get(onset);
      if (prev === undefined || event.midi > prev) onsetMaxMidi.set(onset, event.midi);
    }
    line = Array.from(onsetMaxMidi.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, midi]) => midi);
  }

  const onsetCount = line.length;
  const intervalCount = onsetCount > 1 ? onsetCount - 1 : 0;
  let movingCount = 0;
  let singableCount = 0;
  for (let i = 1; i < onsetCount; i += 1) {
    const interval = Math.abs(line[i] - line[i - 1]);
    if (interval > 0) {
      movingCount += 1;
      if (interval <= 7) singableCount += 1;
    }
  }
  const movingRatio = intervalCount ? movingCount / intervalCount : 0;
  const singableRatio = intervalCount ? singableCount / intervalCount : 0;
  const uniquePitches = countUniqueNumbers(line);
  const monophonicity = onsetCount / Math.max(onsetCount, count);
  const coverage = clamp(unionDuration(events, startBeat, endBeat) / span);
  const averageVelocity = velocitySum / count;
  const averagePitch = pitchSum / count;
  const averageDuration = durationSum / count;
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

function findFirstMeasureEndingAfter(
  timeline: MeasureOccurrence[],
  beat: number,
  hint: number,
): number {
  const length = timeline.length;
  if (hint >= 0 && hint < length) {
    if (timeline[hint].endBeat > beat && (hint === 0 || timeline[hint - 1].endBeat <= beat)) {
      return hint;
    }
    const next = hint + 1;
    if (next < length && timeline[hint].endBeat <= beat && timeline[next].endBeat > beat) {
      return next;
    }
  }
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (timeline[mid].endBeat <= beat) low = mid + 1;
    else high = mid;
  }
  return low;
}

type MeasureOverlapBucket = {
  partIds: number[];
  partEvents: NoteEvent[][];
  partPos: Map<number, number>;
};

function pushOverlapEvent(
  buckets: Array<MeasureOverlapBucket | undefined>,
  measureIndex: number,
  partIdx: number,
  event: NoteEvent,
): void {
  let bucket = buckets[measureIndex];
  if (!bucket) {
    bucket = { partIds: [], partEvents: [], partPos: new Map() };
    buckets[measureIndex] = bucket;
  }
  let pos = bucket.partPos.get(partIdx);
  if (pos === undefined) {
    pos = bucket.partIds.length;
    bucket.partPos.set(partIdx, pos);
    bucket.partIds.push(partIdx);
    bucket.partEvents.push([event]);
  } else {
    bucket.partEvents[pos].push(event);
  }
}

function pushStartEvent(
  startBuckets: Array<NoteEvent[] | undefined>,
  measureIndex: number,
  event: NoteEvent,
): void {
  let list = startBuckets[measureIndex];
  if (!list) {
    list = [event];
    startBuckets[measureIndex] = list;
  } else {
    list.push(event);
  }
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
  const eventCount = events.length;
  for (let i = 0; i < eventCount; i += 1) events[i].ensembleGain = 1;
  const measureCount = timeline.length;
  if (!eventCount || !measureCount) return timeline.map(() => null);

  let monotonicNonOverlapping = true;
  for (let i = 0; i < measureCount; i += 1) {
    const occurrence = timeline[i];
    if (occurrence.startBeat > occurrence.endBeat || (i > 0 && timeline[i - 1].endBeat > occurrence.startBeat)) {
      monotonicNonOverlapping = false;
      break;
    }
  }

  // Map distinct partIds to dense integers 1..K (0 is reserved for noLeader).
  const partIdToIdx = new Map<string, number>();
  const idxToPartId: string[] = [noLeader];
  let lastPartId = "";
  let lastPartIdx = 0;
  const getPartIdx = (partId: string): number => {
    if (partId === lastPartId) return lastPartIdx;
    let idx = partIdToIdx.get(partId);
    if (idx === undefined) {
      idx = idxToPartId.length;
      idxToPartId.push(partId);
      partIdToIdx.set(partId, idx);
    }
    lastPartId = partId;
    lastPartIdx = idx;
    return idx;
  };

  const overlapBuckets = new Array<MeasureOverlapBucket | undefined>(measureCount);
  const startBuckets = new Array<NoteEvent[] | undefined>(measureCount);

  if (monotonicNonOverlapping) {
    let hint = 0;
    for (let i = 0; i < eventCount; i += 1) {
      const event = events[i];
      const partId = event.partId;
      if (!partId) continue;
      const startBeat = event.startBeat;
      const endBeat = startBeat + event.durationBeats;
      const first = findFirstMeasureEndingAfter(timeline, startBeat, hint);
      if (first >= measureCount) continue;
      hint = first;

      // Preserve the original two distinct predicates:
      // 1) emissions use interval overlap (startBeat < occ.endBeat && endBeat > occ.startBeat);
      // 2) ensembleGain assignment uses start containment (startBeat >= occ.startBeat && startBeat < occ.endBeat).
      const firstOcc = timeline[first];
      if (startBeat >= firstOcc.startBeat && startBeat < firstOcc.endBeat) {
        pushStartEvent(startBuckets, first, event);
      }
      const partIdx = getPartIdx(partId);
      for (let m = first; m < measureCount; m += 1) {
        const occ = timeline[m];
        if (occ.startBeat >= endBeat) break;
        if (startBeat < occ.endBeat && endBeat > occ.startBeat) {
          pushOverlapEvent(overlapBuckets, m, partIdx, event);
        }
      }
    }
  } else {
    for (let i = 0; i < eventCount; i += 1) {
      const event = events[i];
      const partId = event.partId;
      if (!partId) continue;
      const startBeat = event.startBeat;
      const endBeat = startBeat + event.durationBeats;
      const partIdx = getPartIdx(partId);
      for (let m = 0; m < measureCount; m += 1) {
        const occ = timeline[m];
        if (startBeat >= occ.startBeat && startBeat < occ.endBeat) {
          pushStartEvent(startBuckets, m, event);
        }
        if (startBeat < occ.endBeat && endBeat > occ.startBeat) {
          pushOverlapEvent(overlapBuckets, m, partIdx, event);
        }
      }
    }
  }

  // Dense-array Viterbi DP preserving exact state order and tie-breaking.
  const priorCache = new Map<string, number>();
  const numStates = idxToPartId.length;
  let prevStateIds = [0];
  let prevScores = [0];
  const backPointers = new Int32Array(measureCount * numStates);

  for (let m = 0; m < measureCount; m += 1) {
    const bucket = overlapBuckets[m];
    const occ = timeline[m];
    const partCount = bucket ? bucket.partIds.length : 0;
    const currStateIds = new Array<number>(partCount + 1);
    const currScores = new Array<number>(partCount + 1);
    currStateIds[0] = 0;
    const rowOffset = m * numStates;
    const prevLen = prevStateIds.length;

    for (let s = 0; s <= partCount; s += 1) {
      const stateId = s === 0 ? 0 : bucket!.partIds[s - 1];
      currStateIds[s] = stateId;
      const emission = s === 0
        ? .72
        : melodicScore(bucket!.partEvents[s - 1], occ.startBeat, occ.endBeat, priorCache);
      let bestScore = Number.NEGATIVE_INFINITY;
      let bestPrevious = 0;
      for (let pi = 0; pi < prevLen; pi += 1) {
        const prevId = prevStateIds[pi];
        const switchCost = prevId === stateId ? 0 : (prevId === 0 || stateId === 0 ? .09 : .24);
        const candidate = prevScores[pi] - switchCost;
        if (candidate > bestScore) {
          bestScore = candidate;
          bestPrevious = prevId;
        }
      }
      currScores[s] = bestScore + emission;
      backPointers[rowOffset + stateId] = bestPrevious;
    }
    prevStateIds = currStateIds;
    prevScores = currScores;
  }

  let bestFinalIdx = 0;
  let bestFinalScore = prevScores[0];
  for (let i = 1; i < prevScores.length; i += 1) {
    if (prevScores[i] > bestFinalScore) {
      bestFinalScore = prevScores[i];
      bestFinalIdx = i;
    }
  }
  let stateId = prevStateIds[bestFinalIdx] ?? 0;
  const leaderIds = new Int32Array(measureCount);
  for (let index = measureCount - 1; index >= 0; index -= 1) {
    leaderIds[index] = stateId;
    stateId = backPointers[index * numStates + stateId];
  }

  const result = new Array<string | null>(measureCount);
  for (let index = 0; index < measureCount; index += 1) {
    const leaderId = leaderIds[index];
    if (leaderId === 0) {
      result[index] = null;
      continue;
    }
    const leaderName = idxToPartId[leaderId];
    result[index] = leaderName;
    const measureEvents = startBuckets[index];
    if (!measureEvents) continue;
    for (let e = 0; e < measureEvents.length; e += 1) {
      if (measureEvents[e].partId === leaderName) {
        measureEvents[e].ensembleGain = 1.38;
      }
    }
  }
  return result;
}

