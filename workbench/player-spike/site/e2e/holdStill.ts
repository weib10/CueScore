import { expect, type Locator } from "@playwright/test";

// "The hole we keep falling into": a state change moves a control the user is about to tap (library rows
// jumping after a status change, the BPM −/+ pushed off the phone bar, the whole bar sliding left when the
// loop range label appeared). expectHoldsStill is the one check for the whole class: snapshot the box of
// every visible tap target in a container, make one state change, wait for the layout to settle and assert
// that nothing moved or changed size and nothing new landed where a target was.

/** What a finger can press: buttons, links, form fields, and ARIA widgets that behave like them. */
const TAP_TARGETS = 'button, [role="button"], a[href], input:not([type="hidden"]), select, textarea, [role="slider"], [role="tab"], [role="switch"]';

/** Targets inside these are an overlay the change itself opens (a dialog, a popover): they may appear freely. */
const OVERLAYS = '[role="dialog"], [aria-modal="true"], .popover-panel';

type TargetBox = { key: string; label: string; left: number; top: number; right: number; bottom: number };

export type HoldsStillOptions = {
  /** Said first in every failure, e.g. "setting B". */
  message: string;
  /**
   * Awaited after the change and before the layout is read: assert the change really took effect (a label
   * appeared, a number changed), so a click that did nothing cannot pass for "nothing moved".
   */
  until?: () => Promise<void>;
  /** Largest move or size change of any edge, in CSS px, that still counts as holding still. Default 1. */
  tolerance?: number;
  /**
   * The control the change taps. It is scrolled into view before the first snapshot, as a finger would do
   * before tapping it: Playwright's own scroll-into-view during the click is not the page moving.
   */
  target?: Locator;
  /** Overlay selector: targets inside it are not compared. Default: dialogs and popover panels. */
  overlays?: string;
  /** A target that was visible before and is gone afterwards is a failure unless the change is meant to remove it. */
  allowDisappear?: boolean;
};

/** Class names that describe state, not identity (marked, is-set, is-loading, has-...): never part of a key. */
const STATE_CLASS = /^(marked|is-.+|has-.+|active|selected|current|open|disabled)$/;

/**
 * The visible tap targets of `container`, each with a key that says which control it is. A control with
 * data-hold-key, an id, or a first non-state class that no other target shares is keyed by that: inserting
 * or removing a sibling cannot make it pair with the wrong control. Anything else is keyed by its place in
 * the DOM (tag and index among same-tag siblings of every ancestor up to the container). Never by label,
 * which changes with state ("A 設為起點" becomes "A 起點第 9 小節"); aria-controls is no good either, it
 * is only there while a popover is open.
 */
function snapshotTargets(container: Locator, overlays: string): Promise<TargetBox[]> {
  return container.evaluate((root, [overlaySelector, targetSelector, stateClass]) => {
    const isState = new RegExp(stateClass);
    const pathOf = (element: Element): string => {
      const parts: string[] = [];
      for (let node: Element | null = element; node && node !== root; node = node.parentElement) {
        const siblings = node.parentElement ? Array.from(node.parentElement.children).filter((child) => child.tagName === node!.tagName) : [node];
        parts.unshift(`${node.tagName.toLowerCase()}[${siblings.indexOf(node)}]`);
      }
      return parts.join(">");
    };
    const elements = Array.from(root.querySelectorAll(targetSelector))
      .filter((element) => !element.closest(overlaySelector))
      .filter((element) => element.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }))
      .filter((element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0; });
    const identityOf = (element: Element): string | null => {
      const holdKey = element.getAttribute("data-hold-key");
      if (holdKey) return `key:${holdKey}`;
      if (element.id) return `#${element.id}`;
      const own = typeof element.className === "string" ? element.className.trim().split(/\s+/).find((name) => name && !isState.test(name)) : undefined;
      return own ? `.${own}` : null;
    };
    const identities = elements.map(identityOf);
    return elements.map((element, index) => {
      const box = element.getBoundingClientRect();
      const identity = identities[index];
      const unique = identity !== null && identities.filter((other) => other === identity).length === 1;
      const text = element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement
        ? element.getAttribute("aria-label") ?? element.getAttribute("placeholder") ?? element.name
        : null;
      const label = element.getAttribute("aria-label") ?? text ?? (element.textContent ?? "").replace(/\s+/g, " ").trim();
      const classes = typeof element.className === "string" && element.className.trim() ? `.${element.className.trim().split(/\s+/)[0]}` : "";
      return {
        key: unique ? identity : pathOf(element),
        label: `${label || "(no label)"}${classes ? ` ${classes}` : ""}`,
        left: box.left, top: box.top, right: box.right, bottom: box.bottom,
      };
    });
  }, [overlays, TAP_TARGETS, STATE_CLASS.source] as const);
}

/** Read the targets again and again until three reads in a row (about 200 ms) are identical. */
async function settledTargets(container: Locator, overlays: string, when: string): Promise<TargetBox[]> {
  let last = "";
  let same = 0;
  let boxes: TargetBox[] = [];
  await expect.poll(async () => {
    boxes = await snapshotTargets(container, overlays);
    const now = JSON.stringify(boxes);
    same = now === last ? same + 1 : 0;
    last = now;
    return same >= 2;
  }, { intervals: [100], timeout: 10_000, message: `the tap targets stopped moving ${when}` }).toBe(true);
  return boxes;
}

const round = (value: number) => Math.round(value * 10) / 10;
const signed = (value: number) => `${value > 0 ? "+" : ""}${round(value)}`;

/**
 * Snapshot every visible tap target in `container`, run `change`, wait until the layout is still, and fail if
 * a target present both before and after moved or changed size by more than the tolerance, or if a target
 * that was not there before now overlaps the old box of any target that was (it landed under the finger).
 * The message lists each by how many CSS px its edges moved, and every target that appeared or disappeared.
 * At least one target must be compared: an empty or unrelated container would pass vacuously.
 */
export async function expectHoldsStill(container: Locator, change: () => Promise<void>, options: HoldsStillOptions): Promise<void> {
  const { message, until, target, tolerance = 1, overlays = OVERLAYS, allowDisappear = false } = options;
  await target?.scrollIntoViewIfNeeded();
  const before = await settledTargets(container, overlays, `before ${message}`);
  expect(before.length, `${message}: tap targets found in the container before the change`).toBeGreaterThan(0);
  await change();
  await until?.();
  const after = await settledTargets(container, overlays, `after ${message}`);

  const afterByKey = new Map(after.map((target) => [target.key, target]));
  const beforeKeys = new Set(before.map((target) => target.key));
  const matched = before.filter((target) => afterByKey.has(target.key));
  const gone = before.filter((target) => !afterByKey.has(target.key));
  const appeared = after.filter((target) => !beforeKeys.has(target.key));
  expect(matched.length, `${message}: tap targets present both before and after (gone: ${gone.map((target) => target.label).join(", ") || "none"}; new: ${appeared.map((target) => target.label).join(", ") || "none"})`).toBeGreaterThan(0);

  const problems: string[] = [];
  for (const old of matched) {
    const now = afterByKey.get(old.key)!;
    const dLeft = now.left - old.left;
    const dTop = now.top - old.top;
    const dRight = now.right - old.right;
    const dBottom = now.bottom - old.bottom;
    if (Math.max(Math.abs(dLeft), Math.abs(dTop), Math.abs(dRight), Math.abs(dBottom)) <= tolerance) continue;
    const dWidth = (now.right - now.left) - (old.right - old.left);
    const dHeight = (now.bottom - now.top) - (old.bottom - old.top);
    const parts = [`left ${signed(dLeft)}`, `top ${signed(dTop)}`];
    if (Math.abs(dWidth) > tolerance) parts.push(`width ${signed(dWidth)}`);
    if (Math.abs(dHeight) > tolerance) parts.push(`height ${signed(dHeight)}`);
    problems.push(`${old.label} [${old.key}]: ${parts.join(", ")} px`);
  }
  // Something new where a target was (or still is): the finger lands on the wrong control.
  for (const added of appeared) {
    for (const old of before) {
      const overlapWidth = Math.min(added.right, old.right) - Math.max(added.left, old.left);
      const overlapHeight = Math.min(added.bottom, old.bottom) - Math.max(added.top, old.top);
      if (overlapWidth > tolerance && overlapHeight > tolerance) problems.push(`${added.label} [${added.key}]: new, and lands on where ${old.label} was`);
    }
  }
  if (!allowDisappear) for (const target of gone) problems.push(`${target.label} [${target.key}]: no longer visible`);

  expect(problems, `${message}: tap targets that moved or resized by more than ${tolerance} px (${matched.length} compared`
    + `${gone.length ? `; disappeared: ${gone.map((target) => target.label).join(", ")}` : ""}`
    + `${appeared.length ? `; appeared: ${appeared.map((target) => target.label).join(", ")}` : ""})`).toEqual([]);
}
