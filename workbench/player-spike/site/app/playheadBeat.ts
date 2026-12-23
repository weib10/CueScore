import { useSyncExternalStore } from "react";

/**
 * Where the playhead is, in beats.
 *
 * It moves on every animation frame. As state of the player it drew the whole player again each time, which an
 * older iPad cannot keep up with; here only the parts that show the position are drawn again.
 */
export type PlayheadBeat = {
  get: () => number;
  set: (beat: number) => void;
  /** Calls onChange when the beat moves; returns the unsubscribe. */
  subscribe: (onChange: () => void) => () => void;
};

export function createPlayheadBeat(): PlayheadBeat {
  let beat = 0;
  const listeners = new Set<() => void>();
  return {
    get: () => beat,
    set: (next) => {
      if (next === beat) return;
      beat = next;
      for (const onChange of [...listeners]) onChange();
    },
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => { listeners.delete(onChange); };
    },
  };
}

/**
 * What `select` makes of the beat. The component is drawn again only when that changes, so it has to be a plain
 * value or an object that is not made anew each time.
 */
export function usePlayheadBeat<T>(playhead: PlayheadBeat, select: (beat: number) => T): T {
  const read = () => select(playhead.get());
  return useSyncExternalStore(playhead.subscribe, read, read);
}
