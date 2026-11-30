import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LayoutMode } from "./useLayoutMode";

/** One preference for every song, not part of a song's practice settings. */
export const COLUMN_COLLAPSED_KEY = "practice-column-collapsed";
/** The exact complement of the stylesheet's @media (max-width: 900px), where the desktop stacks and has no right column. */
export const WIDE_DESKTOP_QUERY = "not all and (max-width: 900px)";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The saved choice; expanded when nothing is saved or storage is unavailable. */
export function readColumnCollapsed(storage: StorageLike | null = browserStorage()): boolean {
  try {
    return storage?.getItem(COLUMN_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeColumnCollapsed(collapsed: boolean, storage: StorageLike | null = browserStorage()): void {
  try {
    storage?.setItem(COLUMN_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch { /* the choice still holds until the page is reloaded */ }
}

const subscribeWide = (onChange: () => void) => {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(WIDE_DESKTOP_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const readWide = () => typeof window === "undefined" || typeof window.matchMedia !== "function"
  || window.matchMedia(WIDE_DESKTOP_QUERY).matches;

/**
 * The desktop's collapsible right column. It can collapse only in the desktop layout wider than
 * 900px; elsewhere `collapsed` is false whatever was saved, so a narrowed window never hides the
 * controls. Collapsing hands the keyboard focus from the pressed button to the one that replaces it.
 */
export function useColumnCollapse(layoutMode: LayoutMode) {
  const wide = useSyncExternalStore(subscribeWide, readWide, () => true);
  const [saved, setSaved] = useState(() => readColumnCollapsed());
  const collapseRef = useRef<HTMLButtonElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const handFocusOver = useRef(false);
  const collapsible = layoutMode === "desktop" && wide;
  const collapsed = collapsible && saved;

  const toggle = useCallback(() => {
    if (typeof document !== "undefined") {
      const active = document.activeElement;
      handFocusOver.current = active !== null && (active === collapseRef.current || active === expandRef.current);
    }
    const next = !saved;
    setSaved(next);
    writeColumnCollapsed(next);
  }, [saved]);

  useEffect(() => {
    if (!handFocusOver.current) return;
    handFocusOver.current = false;
    (collapsed ? expandRef : collapseRef).current?.focus({ preventScroll: true });
  }, [collapsed]);

  return { collapsible, collapsed, toggle, collapseRef, expandRef };
}
