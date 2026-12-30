import { usePlayheadBeat, type PlayheadBeat } from "./playheadBeat";
import type { MeasureRect } from "./testSong";

type NoteStop = NonNullable<MeasureRect["noteStops"]>[number];

type PlayheadLineProps = {
  playhead: PlayheadBeat;
  /** How far through the box it sits in: 0 at its left edge, 1 at its right. */
  progressAt: (beat: number) => number;
  noteStops?: NoteStop[];
  startBeat?: number;
  colorHeads?: boolean;
};

/** Leave a gap for each head the line crosses. Merge overlaps before making the mask for a chord. */
function lineMask(stop: NoteStop) {
  const intervals = stop.heads
    .filter((head) => Math.abs(head.x - stop.x) <= head.width * .54)
    .map(({ y, height }) => ({ top: y - height * .56, bottom: y + height * .56 }))
    .sort((a, b) => a.top - b.top);
  const gaps: typeof intervals = [];
  for (const interval of intervals) {
    const last = gaps[gaps.length - 1];
    if (last && last.bottom >= interval.top) last.bottom = Math.max(last.bottom, interval.bottom);
    else gaps.push(interval);
  }
  if (!gaps.length) return undefined;
  const cuts = gaps.map(({ top, bottom }) => {
    const from = `calc(${top * 100}% - 1px)`;
    const to = `calc(${bottom * 100}% + 1px)`;
    return `black ${from}, transparent ${from}, transparent ${to}, black ${to}`;
  });
  return `linear-gradient(to bottom, ${cuts.join(", ")})`;
}

export function PlayheadLine({ playhead, progressAt, noteStops, startBeat = 0, colorHeads }: PlayheadLineProps) {
  // Returning the same stop until the next attack or rest keeps the SVG out of frame-by-frame updates.
  const position = usePlayheadBeat(playhead, (beat) => {
    if (noteStops?.length) {
      const localBeat = beat - startBeat;
      for (let i = noteStops.length - 1; i >= 0; i--) {
        if (noteStops[i].beat <= localBeat + 1e-7) return noteStops[i];
      }
    }
    return progressAt(beat);
  });
  if (typeof position === "number") {
    return <span className="playhead-line" style={{ left: `${Math.max(0, Math.min(1, position)) * 100}%` }} />;
  }
  const mask = lineMask(position);
  return (
    <span className="note-cursor" aria-hidden="true">
      <span className="playhead-line" style={{ left: `${position.x * 100}%`, WebkitMaskImage: mask, maskImage: mask }} />
      {colorHeads && position.heads.map(({ x, y, width, height, path }, index) => (
        <svg key={index} viewBox="0 0 1 1" preserveAspectRatio="none" style={{
          left: `${(x - width / 2) * 100}%`, top: `${(y - height / 2) * 100}%`,
          width: `${width * 100}%`, height: `${height * 100}%`,
        }}>
          <path d={path} fillRule="evenodd" />
        </svg>
      ))}
    </span>
  );
}
