import { expect, type Locator } from "@playwright/test";

// "The hole we keep falling into": a state change moves a control the user is about to tap (library rows
// jumping after a status change, the BPM −/+ pushed off the phone bar, the whole bar sliding left when the
// loop range label appeared). expectHoldsStill is the one check for the whole class: snapshot the box of
// every visible button in a container, make one state change, wait for the layout to settle and assert that
// no button moved or changed size.

/** Buttons inside these are an overlay the change itself opens (a dialog, a popover): they may appear freely. */
const OVERLAYS = '[role="dialog"], [aria-modal="true"], .popover-panel';

type ButtonBox = { key: string; label: string; left: number; top: number; right: number; bottom: number };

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
  /** Overlay selector: buttons inside it are not compared. Default: dialogs and popover panels. */
  overlays?: string;
  /** A button that was visible before and is gone afterwards is a failure unless the change is meant to remove it. */
  allowDisappear?: boolean;
};

/**
 * The visible buttons of `container`, keyed by where they sit in the DOM: the tag and the index among
 * same-tag siblings of every ancestor up to the container. Not by label, which changes with state
 * ("A 設為起點" becomes "A 起點第 9 小節"); not by class either (marked, is-loading, aria-expanded...).
 */
function snapshotButtons(container: Locator, overlays: string): Promise<ButtonBox[]> {
  return container.evaluate((root, overlaySelector) => {
    const pathOf = (element: Element): string => {
      const parts: string[] = [];
      for (let node: Element | null = element; node && node !== root; node = node.parentElement) {
        const siblings = node.parentElement ? Array.from(node.parentElement.children).filter((child) => child.tagName === node!.tagName) : [node];
        parts.unshift(`${node.tagName.toLowerCase()}[${siblings.indexOf(node)}]`);
      }
      return parts.join(">");
    };
    return Array.from(root.querySelectorAll("button"))
      .filter((button) => !button.closest(overlaySelector))
      .filter((button) => button.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }))
      .map((button) => {
        const box = button.getBoundingClientRect();
        const classes = typeof button.className === "string" && button.className.trim() ? `.${button.className.trim().split(/\s+/)[0]}` : "";
        const label = button.getAttribute("aria-label") ?? (button.textContent ?? "").replace(/\s+/g, " ").trim();
        return { key: pathOf(button), label: `${label || "(no label)"}${classes ? ` ${classes}` : ""}`, left: box.left, top: box.top, right: box.right, bottom: box.bottom };
      })
      .filter((button) => button.right - button.left > 0 && button.bottom - button.top > 0);
  }, overlays);
}

/** Read the buttons again and again until three reads in a row (about 200 ms) are identical. */
async function settledButtons(container: Locator, overlays: string, when: string): Promise<ButtonBox[]> {
  let last = "";
  let same = 0;
  let boxes: ButtonBox[] = [];
  await expect.poll(async () => {
    boxes = await snapshotButtons(container, overlays);
    const now = JSON.stringify(boxes);
    same = now === last ? same + 1 : 0;
    last = now;
    return same >= 2;
  }, { intervals: [100], timeout: 10_000, message: `the buttons stopped moving ${when}` }).toBe(true);
  return boxes;
}

const round = (value: number) => Math.round(value * 10) / 10;
const signed = (value: number) => `${value > 0 ? "+" : ""}${round(value)}`;

/**
 * Snapshot every visible button in `container`, run `change`, wait until the layout is still, and fail if a
 * button present both before and after moved or changed size by more than the tolerance. The message lists
 * every button that did, by how many CSS px its edges moved, and every button that appeared or disappeared.
 * At least one button must be compared: an empty or unrelated container would pass vacuously.
 */
export async function expectHoldsStill(container: Locator, change: () => Promise<void>, options: HoldsStillOptions): Promise<void> {
  const { message, until, target, tolerance = 1, overlays = OVERLAYS, allowDisappear = false } = options;
  await target?.scrollIntoViewIfNeeded();
  const before = await settledButtons(container, overlays, `before ${message}`);
  expect(before.length, `${message}: buttons found in the container before the change`).toBeGreaterThan(0);
  await change();
  await until?.();
  const after = await settledButtons(container, overlays, `after ${message}`);

  const afterByKey = new Map(after.map((button) => [button.key, button]));
  const beforeKeys = new Set(before.map((button) => button.key));
  const matched = before.filter((button) => afterByKey.has(button.key));
  const gone = before.filter((button) => !afterByKey.has(button.key));
  const appeared = after.filter((button) => !beforeKeys.has(button.key));
  expect(matched.length, `${message}: buttons present both before and after (gone: ${gone.map((button) => button.label).join(", ") || "none"}; new: ${appeared.map((button) => button.label).join(", ") || "none"})`).toBeGreaterThan(0);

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
  if (!allowDisappear) for (const button of gone) problems.push(`${button.label} [${button.key}]: no longer visible`);

  expect(problems, `${message}: buttons that moved or resized by more than ${tolerance} px (${matched.length} compared`
    + `${gone.length ? `; disappeared: ${gone.map((button) => button.label).join(", ")}` : ""}`
    + `${appeared.length ? `; appeared: ${appeared.map((button) => button.label).join(", ")}` : ""})`).toEqual([]);
}
