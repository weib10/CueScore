export type PlaybackMeasure = {
  printedNumber: number;
  repeatForward: boolean;
  repeatBackward: boolean;
  repeatTimes: number;
  endingNumbers: number[];
  segno?: string;
  coda?: string;
  dalSegno?: string;
  toCoda?: string;
};

export function performanceOrder(measures: PlaybackMeasure[]): number[] {
  const result: number[] = [];
  const segnos = new Map<string, number>();
  const codas = new Map<string, number>();
  measures.forEach((measure, index) => {
    if (measure.segno && !segnos.has(measure.segno)) segnos.set(measure.segno, index);
    if (measure.coda && !codas.has(measure.coda)) codas.set(measure.coda, index);
  });

  let repeatStart = 0;
  let repeatPass = 1;
  let repeatedCount = 0;
  let index = 0;
  let guard = 0;
  let codaArmed = false;
  const takenDalSegnos = new Set<number>();
  const takenCodas = new Set<number>();
  const maxSteps = Math.max(64, measures.length * 8);

  while (index < measures.length && guard < maxSteps) {
    guard += 1;
    const measure = measures[index];
    if (measure.repeatForward) {
      // Skipping a first ending also skips its backward barline. A different
      // forward barline starts a new section; revisiting this one keeps its pass.
      if (repeatStart !== index) repeatedCount = 0;
      repeatStart = index;
      if (repeatedCount === 0) repeatPass = 1;
    }
    if (measure.endingNumbers.length && !measure.endingNumbers.includes(repeatPass)) {
      index += 1;
      continue;
    }

    result.push(index);

    if (measure.dalSegno && !takenDalSegnos.has(index)) {
      const destination = segnos.get(measure.dalSegno);
      if (destination !== undefined) {
        takenDalSegnos.add(index);
        codaArmed = true;
        repeatedCount = 0;
        repeatPass = 1;
        repeatStart = destination;
        index = destination;
        continue;
      }
    }

    if (codaArmed && measure.toCoda && !takenCodas.has(index)) {
      const destination = codas.get(measure.toCoda);
      if (destination !== undefined) {
        takenCodas.add(index);
        codaArmed = false;
        repeatedCount = 0;
        repeatPass = 1;
        repeatStart = destination;
        index = destination;
        continue;
      }
    }

    if (measure.repeatBackward && repeatedCount < measure.repeatTimes - 1) {
      repeatedCount += 1;
      repeatPass = repeatedCount + 1;
      index = repeatStart;
    } else {
      if (measure.repeatBackward) {
        repeatedCount = 0;
        repeatPass = 1;
        repeatStart = index + 1;
      }
      index += 1;
    }
  }
  return result;
}

export type TimelineOccurrence = {
  printedMeasureId: string;
  startBeat: number;
  endBeat: number;
  pass: number;
};

export function occurrenceForMeasureClick<T extends TimelineOccurrence>(
  timeline: readonly T[],
  currentBeat: number,
  measureId: string,
): T | undefined {
  if (!timeline.length) return undefined;
  const beat = Number.isFinite(currentBeat) ? currentBeat : 0;
  let currentIndex = timeline.findIndex((item) => beat >= item.startBeat && beat < item.endBeat);
  if (currentIndex < 0) currentIndex = beat < timeline[0].startBeat ? 0 : timeline.length - 1;

  // Split the timeline into passes: a backward repeat or D.S. starts a new pass
  // when it revisits a bar already in this pass or jumps back to an earlier bar.
  const firstIndex = new Map<string, number>();
  let segment = 0;
  let maxRevisited = -1;
  const seenInSegment = new Set<string>();
  const segments: number[] = new Array(timeline.length);
  for (let i = 0; i < timeline.length; i += 1) {
    const id = timeline[i].printedMeasureId;
    const first = firstIndex.get(id);
    const isRevisit = first !== undefined;
    if (seenInSegment.has(id) || (isRevisit && first <= maxRevisited)) {
      segment += 1;
      seenInSegment.clear();
      maxRevisited = -1;
    }
    if (!isRevisit) firstIndex.set(id, i);
    else if (first > maxRevisited) maxRevisited = first;
    seenInSegment.add(id);
    segments[i] = segment;
  }

  const currentSegment = segments[currentIndex];
  const inCurrentPass = timeline.find((item, index) => segments[index] === currentSegment && item.printedMeasureId === measureId);
  if (inCurrentPass) return inCurrentPass;
  const nextAfter = timeline.find((item, index) => index > currentIndex && item.printedMeasureId === measureId);
  if (nextAfter) return nextAfter;
  for (let i = currentIndex - 1; i >= 0; i -= 1) {
    if (timeline[i].printedMeasureId === measureId) return timeline[i];
  }
  return undefined;
}
