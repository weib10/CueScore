import { useSyncExternalStore } from "react";

/**
 * The three layouts of Phase 2. The app writes the value once, as data-layout on
 * the root element of each screen, and the CSS arranges itself by it; this hook is
 * the only place in the JavaScript that decides it.
 */
export type LayoutMode = "desktop" | "tablet" | "mobile";

export const COARSE_POINTER_QUERY = "(pointer: coarse)";
/** The same boundary as the stylesheet's @media (max-width: 700px). */
export const NARROW_QUERY = "(max-width: 700px)";

/** Width ≤ 700px → mobile; wider with a coarse (touch) pointer → tablet; otherwise desktop. */
export function layoutModeFor(coarsePointer: boolean, narrow: boolean): LayoutMode {
  if (narrow) return "mobile";
  return coarsePointer ? "tablet" : "desktop";
}

type MediaWindow = Pick<Window, "matchMedia">;

function currentWindow(): MediaWindow | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window : null;
}

/** The layout for this window now; "desktop" where there is no matchMedia (server render). */
export function readLayoutMode(win: MediaWindow | null = currentWindow()): LayoutMode {
  if (!win) return "desktop";
  return layoutModeFor(win.matchMedia(COARSE_POINTER_QUERY).matches, win.matchMedia(NARROW_QUERY).matches);
}

/** Calls onChange whenever either media query flips (no resize polling); returns the unsubscribe. */
export function subscribeLayoutMode(onChange: () => void, win: MediaWindow | null = currentWindow()): () => void {
  if (!win) return () => {};
  const queries = [win.matchMedia(COARSE_POINTER_QUERY), win.matchMedia(NARROW_QUERY)];
  for (const query of queries) query.addEventListener("change", onChange);
  return () => {
    for (const query of queries) query.removeEventListener("change", onChange);
  };
}

const serverLayoutMode = (): LayoutMode => "desktop";

/**
 * The current layout, re-rendering when it changes. Call it once for the whole app
 * (LibraryApp does, above both screens) and pass the value down.
 */
export function useLayoutMode(): LayoutMode {
  return useSyncExternalStore(subscribeLayoutMode, readLayoutMode, serverLayoutMode);
}
