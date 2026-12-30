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
  const intervals = stop.glyphs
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

/** A printed multi-rest stays lit while its thin line tracks the bars inside it. */
function RestProgress({ playhead, progressAt }: PlayheadLineProps) {
  const x = usePlayheadBeat(playhead, progressAt);
  return <span className="playhead-line" style={{ left: `${Math.max(0, Math.min(1, x)) * 100}%` }} />;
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
      {(position.span ?? 1) > 1 ? <RestProgress playhead={playhead} progressAt={progressAt} /> : (
        <span className="playhead-line" style={{ left: `${position.x * 100}%`, WebkitMaskImage: mask, maskImage: mask }} />
      )}
      {colorHeads && (
        <svg viewBox="0 0 1 1" preserveAspectRatio="none">
          {position.glyphs.map(({ x, y, width, height, path }, index) => (
            <path key={index} d={path} fillRule="evenodd"
              transform={`translate(${x - width / 2} ${y - height / 2}) scale(${width} ${height})`} />
          ))}
        </svg>
      )}
    </span>
  );
}
