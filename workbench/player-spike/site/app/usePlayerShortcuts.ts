import { useEffect, useRef } from "react";
import { decideKey, type ShortcutAction } from "./playerShortcuts";

export type PlayerShortcutOptions = {
  /** What each key does. An action left out is a no-op and its key keeps its browser default. */
  actions: Partial<Record<ShortcutAction, () => void>>;
  /** Escape: close whatever is open, topmost first. */
  onEscape: () => void;
  blocked: boolean;
  helpOpen: boolean;
  metronomeVisible: boolean;
  displayMode?: "page" | "continuous";
};

/**
 * The player's single keydown listener. The latest handlers and flags are kept in a ref, so the
 * listener is added once and never re-added while the player renders.
 */
export function usePlayerShortcuts(options: PlayerShortcutOptions): void {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const { actions, onEscape, blocked, helpOpen, metronomeVisible, displayMode } = latest.current;
      const decision = decideKey(event, { blocked, helpOpen, metronomeVisible, displayMode });
      if (!decision) return;
      if (decision.type === "escape") {
        onEscape();
        return;
      }
      const run = actions[decision.action];
      if (!run) return;
      event.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
