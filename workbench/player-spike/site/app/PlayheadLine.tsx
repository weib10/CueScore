import { usePlayheadBeat, type PlayheadBeat } from "./playheadBeat";

type PlayheadLineProps = {
  playhead: PlayheadBeat;
  /** How far through the box it sits in: 0 at its left edge, 1 at its right. */
  progressAt: (beat: number) => number;
};

/** The line that crosses the current measure: the one thing on the score that is drawn on every frame. */
export function PlayheadLine({ playhead, progressAt }: PlayheadLineProps) {
  const progress = usePlayheadBeat(playhead, progressAt);
  return <span className="playhead-line" style={{ left: `${Math.max(0, Math.min(1, progress)) * 100}%` }} />;
}
