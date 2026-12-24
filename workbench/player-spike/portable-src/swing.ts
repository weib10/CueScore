/** In swing the second eighth of a quarter comes two thirds through it, not in its middle. */
const late = 2 / 3;
const same = .001;

/**
 * Where each moment of a swung bar is played, all in quarters from the start of the bar. Only a quarter in which every
 * note starts and ends on the quarter or in its middle swings; sixteenths and triplets are played as they are written.
 * `missing` is what a pickup bar lacks at its start.
 */
export function swingOf(notes: Array<{ start: number; duration: number }>, missing: number): (offset: number) => number {
  const partOf = (offset: number) => {
    const quarter = Math.floor(offset + missing + same);
    return { quarter, within: offset + missing - quarter };
  };
  const straight = new Set(
    notes.flatMap(({ start, duration }) => [partOf(start), partOf(start + duration)])
      .filter(({ within }) => within > same && Math.abs(within - .5) > same)
      .map(({ quarter }) => quarter),
  );
  return (offset) => {
    const { quarter, within } = partOf(offset);
    if (within < same || straight.has(quarter)) return offset;
    return quarter - missing + (within <= .5 ? within * late / .5 : late + (within - .5) * (1 - late) / .5);
  };
}
