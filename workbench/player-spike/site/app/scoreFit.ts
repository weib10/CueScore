import type { LayoutMode } from "./useLayoutMode";

/**
 * How the score fits the screen: "page" shows one whole page at a time (整頁); "continuous" stacks the pages at
 * the width of the score area and scrolls up and down (符合寬度; the desktop calls it 連續).
 */
export type DisplayMode = "page" | "continuous";

/**
 * The version of the practice-settings:<songId> record PracticePlayer writes. From 6 on, the record holds
 * displayMode only when the person chose one (null otherwise), so the screen's own default can apply.
 */
export const practiceSettingsVersion = 6;

/**
 * The mode a song opens in when the person has not chosen one. An iPad held sideways (the "tablet" layout in
 * landscape; a phone held sideways is that layout too) fits the width, because a whole portrait page on a wide
 * screen uses about half of it; everything else shows the whole page.
 */
export function defaultDisplayMode(layout: LayoutMode, landscape: boolean): DisplayMode {
  return layout === "tablet" && landscape ? "continuous" : "page";
}

/** The mode on screen: the person's choice for this song, else the screen's default. */
export function effectiveDisplayMode(choice: DisplayMode | null, layout: LayoutMode, landscape: boolean): DisplayMode {
  return choice ?? defaultDisplayMode(layout, landscape);
}

/**
 * The mode the person chose for a song, from its stored practice-settings record; null when there is no choice.
 * Before version 6 every save (a BPM or volume change) also wrote whatever mode was on screen, and that was "page"
 * unless the person had picked 連續, so from those records only "continuous" is known to be a choice.
 */
export function storedDisplayModeChoice(record: unknown): DisplayMode | null {
  if (!record || typeof record !== "object") return null;
  const { version, displayMode } = record as { version?: unknown; displayMode?: unknown };
  if (typeof version === "number" && version >= practiceSettingsVersion) {
    return displayMode === "page" || displayMode === "continuous" ? displayMode : null;
  }
  return displayMode === "continuous" ? "continuous" : null;
}
