import type { LayoutMode } from "./useLayoutMode";

/** The decisions of dragging the control drawer closed. Pure: useDrawerDrag.ts feeds it the pointer. */

/** The drawer is a sheet from the bottom (drag down) or a side panel from the right (drag right). */
export type DrawerAxis = "x" | "y";

/** The same condition as the landscape block of touch.css. */
export const LANDSCAPE_QUERY = "(orientation: landscape)";

/** Less movement than this (px, any direction) is a tap: the buttons in the head keep their clicks. */
export const TAP_SLOP = 8;
/** Closing by distance: the drawer was pulled past this fraction of its own size. */
export const CLOSE_FRACTION = 0.25;
/** Closing by flick: pulled at least this far (px) and let go faster than this (px per ms). */
export const FLICK_MIN_DISTANCE = 80;
export const FLICK_VELOCITY = 0.5;
/** The release velocity is measured over the last this many ms of the drag. */
export const VELOCITY_WINDOW_MS = 100;

/** Tablet + landscape is the side panel, the other touch layouts are bottom sheets, the desktop has no drawer. */
export function drawerAxis(layoutMode: LayoutMode, landscape: boolean): DrawerAxis | null {
  if (layoutMode === "desktop") return null;
  return layoutMode === "tablet" && landscape ? "x" : "y";
}

/** True once the pointer has moved far enough from where it went down that it is no longer a tap. */
export function exceedsTapSlop(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= TAP_SLOP;
}

/**
 * How far the drawer follows the pointer: along its axis, toward closing only (up and left do nothing),
 * and no farther than its own size plus the 40px the closed position adds.
 */
export function dragOffset(axis: DrawerAxis, dx: number, dy: number, size: number): number {
  const along = axis === "y" ? dy : dx;
  return Math.min(Math.max(0, along), size + 40);
}

export type DragSample = { time: number; offset: number };

/** Px per ms toward closing over the last VELOCITY_WINDOW_MS before the last sample; 0 for a pointer that rested. */
export function releaseVelocity(samples: readonly DragSample[]): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  const first = samples.find((sample) => last.time - sample.time <= VELOCITY_WINDOW_MS) ?? last;
  const elapsed = last.time - first.time;
  return elapsed > 0 ? (last.offset - first.offset) / elapsed : 0;
}

/** On release: close when pulled past a quarter of the drawer, or 80px with a quick flick; otherwise snap back. */
export function shouldClose(offset: number, size: number, velocity: number): boolean {
  if (offset <= 0) return false;
  return offset >= size * CLOSE_FRACTION || (offset >= FLICK_MIN_DISTANCE && velocity > FLICK_VELOCITY);
}

/** The inline transform that follows the pointer. */
export function dragTransform(axis: DrawerAxis, offset: number): string {
  return `${axis === "y" ? "translateY" : "translateX"}(${offset}px)`;
}
