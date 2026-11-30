import { useEffect, useRef, type RefObject } from "react";
import {
  LANDSCAPE_QUERY, dragOffset, dragTransform, drawerAxis, exceedsTapSlop, releaseVelocity, shouldClose,
  type DragSample, type DrawerAxis,
} from "./drawerDrag";
import type { LayoutMode } from "./useLayoutMode";

type Gesture = {
  pointerId: number;
  axis: DrawerAxis;
  startX: number;
  startY: number;
  size: number;
  offset: number;
  dragging: boolean;
  samples: DragSample[];
};

type DrawerDragOptions = {
  /** The <aside> that is the drawer. Its .drawer-head (handle and tabs) is the drag zone. */
  drawerRef: RefObject<HTMLElement | null>;
  layoutMode: LayoutMode;
  open: boolean;
  /** Called when a drag ends past the threshold; it closes the drawer (and moves the focus). */
  onClose: () => void;
};

/** A click this soon after the end of a drag belongs to the drag, not to the button under the finger. */
const SWALLOW_CLICK_MS = 400;

/**
 * Drag the open control drawer closed by its head: down for a bottom sheet, right for the side panel.
 * Pointer Events, so a finger, a pen and a mouse all work. While dragging, the transform is written straight
 * to the drawer's style (no React state per move, no transition); on release it closes or snaps back by
 * clearing the inline style, so the stylesheet's own transition (and its reduced-motion rule) does the moving.
 * Under 8px of movement nothing happens, so taps on the handle, the tabs and ✕ are untouched, and the click
 * that ends a real drag is swallowed. A no-op on the desktop layout and while the drawer is closed.
 */
export function useDrawerDrag({ drawerRef, layoutMode, open, onClose }: DrawerDragOptions): void {
  const latest = useRef({ layoutMode, onClose });
  useEffect(() => {
    latest.current = { layoutMode, onClose };
  });
  /** Until when (performance.now()) a click on the head is the tail of a drag. Cleared by the next pointerdown. */
  const swallowUntil = useRef(0);

  // Always on, so the click that comes after the drawer has already closed (and the drag effect is gone) is swallowed too.
  useEffect(() => {
    const aside = drawerRef.current;
    if (!aside) return;
    const onClickCapture = (event: MouseEvent) => {
      if (performance.now() >= swallowUntil.current) return;
      if (!(event.target instanceof Element) || !event.target.closest(".drawer-head")) return;
      swallowUntil.current = 0;
      event.preventDefault();
      event.stopPropagation();
    };
    aside.addEventListener("click", onClickCapture, true);
    return () => aside.removeEventListener("click", onClickCapture, true);
  }, [drawerRef]);

  const active = layoutMode !== "desktop" && open;
  useEffect(() => {
    const found = drawerRef.current;
    const foundHead = found?.querySelector<HTMLElement>(".drawer-head");
    if (!active || !found || !foundHead) return;
    // Function declarations below do not keep the narrowing of the guard, so these two are typed non-null.
    const aside: HTMLElement = found;
    const head: HTMLElement = foundHead;
    const doc = head.ownerDocument;

    let gesture: Gesture | null = null;

    const resetStyle = () => {
      aside.style.transition = "";
      aside.style.transform = "";
    };

    // Before the drag starts, a mouse (unlike a finger) is not captured, so it moves over whatever is
    // under it: the move, up and cancel listeners sit on the document from pointerdown until the gesture ends.
    const stopListening = () => {
      doc.removeEventListener("pointermove", onPointerMove);
      doc.removeEventListener("pointerup", onPointerUp);
      doc.removeEventListener("pointercancel", onPointerCancel);
    };

    function onPointerDown(event: PointerEvent) {
      swallowUntil.current = 0;
      if (gesture || !event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
      const axis = drawerAxis(latest.current.layoutMode, window.matchMedia(LANDSCAPE_QUERY).matches);
      if (!axis) return;
      gesture = {
        pointerId: event.pointerId,
        axis,
        startX: event.clientX,
        startY: event.clientY,
        size: axis === "y" ? aside.offsetHeight : aside.offsetWidth,
        offset: 0,
        dragging: false,
        samples: [],
      };
      doc.addEventListener("pointermove", onPointerMove);
      doc.addEventListener("pointerup", onPointerUp);
      doc.addEventListener("pointercancel", onPointerCancel);
    }

    function onPointerMove(event: PointerEvent) {
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      if (!gesture.dragging) {
        if (!exceedsTapSlop(dx, dy)) return;
        gesture.dragging = true;
        // Only a real drag takes the pointer: capturing at pointerdown would move the click of a tap off its button.
        try { head.setPointerCapture(event.pointerId); } catch { /* the pointer is already gone */ }
        aside.style.transition = "none";
      }
      gesture.offset = dragOffset(gesture.axis, dx, dy, gesture.size);
      gesture.samples.push({ time: event.timeStamp, offset: gesture.offset });
      aside.style.transform = dragTransform(gesture.axis, gesture.offset);
    }

    function onPointerUp(event: PointerEvent) {
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      const ended = gesture;
      gesture = null;
      stopListening();
      if (!ended.dragging) return;
      swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
      const samples = [...ended.samples, { time: event.timeStamp, offset: ended.offset }];
      const closing = shouldClose(ended.offset, ended.size, releaseVelocity(samples));
      // Close first: React applies data-drawer="closed" before the next frame, and clearing the inline
      // style in the same turn lets the CSS transition carry the drawer from where the finger left it.
      if (closing) latest.current.onClose();
      resetStyle();
    }

    function onPointerCancel(event: PointerEvent) {
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      const dragging = gesture.dragging;
      gesture = null;
      stopListening();
      if (dragging) resetStyle();
    }

    head.addEventListener("pointerdown", onPointerDown);
    return () => {
      head.removeEventListener("pointerdown", onPointerDown);
      stopListening();
      if (gesture) resetStyle();
    };
  }, [active, drawerRef]);
}
