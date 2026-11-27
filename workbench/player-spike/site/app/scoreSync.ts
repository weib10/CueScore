import type { MeasureOccurrence, TempoPoint } from "./testSong";
import type { YouTubeSegment } from "./youtubeTypes";

const positive = (value: number, fallback: number): number => (
  Number.isFinite(value) && value > 0 ? value : fallback
);

export function normalizedTempoMap(points: TempoPoint[] | undefined, fallbackBpm: number): TempoPoint[] {
  const fallback = positive(fallbackBpm, 76);
  const sorted = (points ?? [])
    .filter((point) => Number.isFinite(point.beat) && point.beat >= 0 && Number.isFinite(point.bpm) && point.bpm > 0)
    .sort((left, right) => left.beat - right.beat);
  const result: TempoPoint[] = [];
  for (const point of sorted) {
    const previous = result[result.length - 1];
    if (previous && Math.abs(previous.beat - point.beat) < .0001) {
      previous.bpm = point.bpm;
    } else if (!previous || Math.abs(previous.bpm - point.bpm) > .0001) {
      result.push({ beat: point.beat, bpm: point.bpm });
    }
  }
  if (!result.length || result[0].beat > 0) result.unshift({ beat: 0, bpm: fallback });
  return result;
}

export function scoreSecondsAtBeat(beat: number, points: TempoPoint[] | undefined, fallbackBpm: number): number {
  const target = Math.max(0, Number.isFinite(beat) ? beat : 0);
  const tempoMap = normalizedTempoMap(points, fallbackBpm);
  let seconds = 0;
  let cursorBeat = 0;
  let bpm = tempoMap[0].bpm;
  for (let index = 1; index < tempoMap.length; index += 1) {
    const next = tempoMap[index];
    if (next.beat >= target) break;
    seconds += Math.max(0, next.beat - cursorBeat) * 60 / bpm;
    cursorBeat = next.beat;
    bpm = next.bpm;
  }
  return seconds + Math.max(0, target - cursorBeat) * 60 / bpm;
}

export function beatAtScoreSeconds(seconds: number, points: TempoPoint[] | undefined, fallbackBpm: number): number {
  let remaining = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const tempoMap = normalizedTempoMap(points, fallbackBpm);
  let cursorBeat = 0;
  let bpm = tempoMap[0].bpm;
  for (let index = 1; index < tempoMap.length; index += 1) {
    const next = tempoMap[index];
    const spanSeconds = Math.max(0, next.beat - cursorBeat) * 60 / bpm;
    if (remaining <= spanSeconds) return cursorBeat + remaining * bpm / 60;
    remaining -= spanSeconds;
    cursorBeat = next.beat;
    bpm = next.bpm;
  }
  return cursorBeat + remaining * bpm / 60;
}

export function occurrenceBounds(
  timeline: MeasureOccurrence[],
  segment: YouTubeSegment,
): { startBeat: number; endBeat: number } | null {
  const startIndex = timeline.findIndex((item) => item.occurrenceId === segment.scoreStartOccurrenceId);
  const endIndex = timeline.findIndex((item) => item.occurrenceId === segment.scoreEndOccurrenceId);
  if (startIndex < 0 || endIndex < startIndex) return null;
  return { startBeat: timeline[startIndex].startBeat, endBeat: timeline[endIndex].endBeat };
}

export function videoTimeToBeat(options: {
  videoSeconds: number;
  segment: YouTubeSegment;
  timeline: MeasureOccurrence[];
  tempoMap?: TempoPoint[];
  fallbackBpm: number;
}): number {
  const bounds = occurrenceBounds(options.timeline, options.segment);
  if (!bounds) return 0;
  const videoDuration = Math.max(.001, options.segment.endSeconds - options.segment.startSeconds);
  const progress = Math.max(0, Math.min(1, (options.videoSeconds - options.segment.startSeconds) / videoDuration));
  const scoreStart = scoreSecondsAtBeat(bounds.startBeat, options.tempoMap, options.fallbackBpm);
  const scoreEnd = scoreSecondsAtBeat(bounds.endBeat, options.tempoMap, options.fallbackBpm);
  return beatAtScoreSeconds(scoreStart + progress * Math.max(.001, scoreEnd - scoreStart), options.tempoMap, options.fallbackBpm);
}

export function beatToVideoTime(options: {
  beat: number;
  segment: YouTubeSegment;
  timeline: MeasureOccurrence[];
  tempoMap?: TempoPoint[];
  fallbackBpm: number;
}): number {
  const bounds = occurrenceBounds(options.timeline, options.segment);
  if (!bounds) return options.segment.startSeconds;
  const scoreStart = scoreSecondsAtBeat(bounds.startBeat, options.tempoMap, options.fallbackBpm);
  const scoreEnd = scoreSecondsAtBeat(bounds.endBeat, options.tempoMap, options.fallbackBpm);
  const current = scoreSecondsAtBeat(Math.max(bounds.startBeat, Math.min(bounds.endBeat, options.beat)), options.tempoMap, options.fallbackBpm);
  const progress = (current - scoreStart) / Math.max(.001, scoreEnd - scoreStart);
  return options.segment.startSeconds + progress * (options.segment.endSeconds - options.segment.startSeconds);
}

