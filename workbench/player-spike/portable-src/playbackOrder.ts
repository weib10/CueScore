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
