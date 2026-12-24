import type { NoteEvent } from "./testSong";

/** How loud a note is at this beat: straight lines from its start from point to point of its swell; the last one holds. */
export function velocityAt({ startBeat, velocity, swell = [] }: NoteEvent, beat: number): number {
  let from = { beat: startBeat, velocity };
  for (const to of swell) {
    if (beat < to.beat) return from.velocity + (to.velocity - from.velocity) * Math.max(0, beat - from.beat) / (to.beat - from.beat);
    from = to;
  }
  return from.velocity;
}

/** The loudness of a piece of a note, for the notes a trill is written out as. */
export function swellBetween(event: NoteEvent, from: number, to: number): Pick<NoteEvent, "velocity" | "swell"> {
  const velocity = velocityAt(event, from);
  const swell = [
    ...(event.swell ?? []).filter(({ beat }) => beat > from && beat < to),
    { beat: to, velocity: velocityAt(event, to) },
  ];
  return { velocity, swell: swell.some((point) => point.velocity !== velocity) ? swell : undefined };
}
