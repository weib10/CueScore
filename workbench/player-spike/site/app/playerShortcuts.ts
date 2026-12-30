/**
 * The player's keyboard shortcuts as plain functions, with no React in them, so the key map
 * and its guards can be tested on their own (usePlayerShortcuts.ts is the one listener).
 */
export type ShortcutAction =
  | "togglePlay"
  | "prevMeasure"
  | "nextMeasure"
  | "prevPage"
  | "nextPage"
  | "restart"
  | "setA"
  | "setB"
  | "clearLoop"
  | "bpmDown"
  | "bpmUp"
  | "bpmReset"
  | "toggleBeat"
  | "toggleColumn"
  | "showHelp";

/** The part of a KeyboardEvent the key map reads; the test harnesses pass plain objects. */
export type ShortcutKeyEvent = {
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  target?: unknown;
};

export type ShortcutContext = {
  /** The total-score dialog is open: it owns the keyboard. */
  blocked: boolean;
  /** The shortcut help is open: only Escape and ? (which closes it) act. */
  helpOpen: boolean;
  /** The independent metronome is open: keys typed inside it are its own. */
  metronomeVisible: boolean;
  /** Whole-page or continuous mode: ArrowUp/ArrowDown only turn pages in whole-page mode. */
  displayMode?: "page" | "continuous";
};

export type KeyDecision = { type: "escape" } | { type: "action"; action: ShortcutAction } | null;

/** Held keys repeat; these would flicker or fire over and over, so only the first press counts. */
const singlePress: ReadonlySet<ShortcutAction> = new Set([
  "prevPage", "nextPage", "restart", "setA", "setB", "clearLoop", "bpmReset", "toggleBeat", "toggleColumn", "showHelp",
]);

/** Which action a key press stands for, ignoring every guard; null for any other key. */
export function shortcutForKey(event: ShortcutKeyEvent): ShortcutAction | null {
  const key = event.key ?? "";
  const code = event.code ?? "";
  if (code === "Space" || key === " ") return "togglePlay";
  if (code === "ArrowLeft" || key === "ArrowLeft") return "prevMeasure";
  if (code === "ArrowRight" || key === "ArrowRight") return "nextMeasure";
  if (code === "PageUp" || key === "PageUp") return "prevPage";
  if (code === "PageDown" || key === "PageDown") return "nextPage";
  if (code === "ArrowUp" || key === "ArrowUp") return "prevPage";
  if (code === "ArrowDown" || key === "ArrowDown") return "nextPage";
  if (key === "Home") return "restart";
  if (key === "-" || code === "NumpadSubtract") return "bpmDown";
  // "+" is Shift+= and the numpad plus; "=" is the unshifted key.
  if (key === "=" || key === "+" || code === "NumpadAdd") return "bpmUp";
  if (key === "0") return "bpmReset";
  if (key === "\\") return "toggleColumn";
  if (key === "?") return "showHelp";
  switch (key.toLowerCase()) {
    case "a": return "setA";
    case "b": return "setB";
    case "c": return "clearLoop";
    case "m": return "toggleBeat";
    default: return null;
  }
}

/** Typing targets keep every key (a range input, for one, uses the arrows and Space itself). */
export function isTypingTarget(target: unknown): boolean {
  const element = target as { tagName?: string; isContentEditable?: boolean } | null | undefined;
  const tag = element?.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(element?.isContentEditable);
}

/**
 * The keys a focused button keeps for itself. Chrome and Edge leave the focus on a button after a mouse click, so
 * every other shortcut must still work there: Space and Enter activate the button (a shortcut on them would
 * activate it twice), and the arrows move between the tabs of a tablist.
 */
function buttonKeepsKey(event: ShortcutKeyEvent): boolean {
  const target = event.target as { tagName?: string; closest?: (selector: string) => unknown } | null | undefined;
  if (target?.tagName?.toUpperCase() !== "BUTTON") return false;
  if (event.key === " " || event.code === "Space" || event.key === "Enter") return true;
  const arrow = event.key === "ArrowLeft" || event.key === "ArrowRight" || event.code === "ArrowLeft" || event.code === "ArrowRight";
  return arrow && Boolean(target.closest?.('[role="tablist"]'));
}

/**
 * What a key press does: close something (Escape), run an action, or nothing. The order is the
 * order the player has always used: modifiers and the total-score dialog first, then Escape,
 * then the open help, the independent metronome's own keys, and typing targets.
 */
export function decideKey(event: ShortcutKeyEvent, context: ShortcutContext): KeyDecision {
  if (context.blocked || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.key === "Escape") return { type: "escape" };
  const action = shortcutForKey(event);
  if (context.helpOpen) {
    return action === "showHelp" && !event.repeat ? { type: "action", action } : null;
  }
  const target = event.target as { closest?: (selector: string) => unknown } | null | undefined;
  if (context.metronomeVisible && target?.closest?.(".independent-metronome")) return null;
  if (isTypingTarget(event.target) || buttonKeepsKey(event)) return null;
  if (!action) return null;
  const isVerticalArrow = event.code === "ArrowUp" || event.key === "ArrowUp" || event.code === "ArrowDown" || event.key === "ArrowDown";
  if (isVerticalArrow && context.displayMode !== "page") return null;
  if (event.repeat && singlePress.has(action)) return null;
  return { type: "action", action };
}
