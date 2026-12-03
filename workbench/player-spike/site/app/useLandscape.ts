import { useSyncExternalStore } from "react";

/** The same query touch.css lays the iPad out by, so the script and the stylesheet never disagree. */
export const LANDSCAPE_QUERY = "(orientation: landscape)";

type MediaWindow = Pick<Window, "matchMedia">;

function currentWindow(): MediaWindow | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window : null;
}

/** Whether the window is wider than tall now; false where there is no matchMedia (server render). */
export function readLandscape(win: MediaWindow | null = currentWindow()): boolean {
  return Boolean(win?.matchMedia(LANDSCAPE_QUERY).matches);
}

/** Calls onChange when the orientation flips; returns the unsubscribe. */
export function subscribeLandscape(onChange: () => void, win: MediaWindow | null = currentWindow()): () => void {
  if (!win) return () => {};
  const query = win.matchMedia(LANDSCAPE_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

const serverLandscape = () => false;

/** Whether the window is in landscape, re-rendering when the device turns. */
export function useLandscape(): boolean {
  return useSyncExternalStore(subscribeLandscape, readLandscape, serverLandscape);
}
