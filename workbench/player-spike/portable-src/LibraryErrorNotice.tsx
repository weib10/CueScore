import type { MouseEvent as ReactMouseEvent, RefObject } from "react";

/** A failed action: what to say, which song it was about (if one), and whether doing the same again may work. */
export type LibraryError = { text: string; songId?: string; retry?: boolean };

type LibraryErrorNoticeProps = {
  noticeRef: RefObject<HTMLDivElement | null>;
  text: string;
  /** Over the list, on the screen wherever it is scrolled to. False puts it in the page. */
  floating: boolean;
  onRetry?: () => void;
  onDismiss: () => void;
};

/** A notice is gone at the first tap, so a hurried second one on the same spot would open the song underneath: swallow it. */
export function swallowSecondTap(first: ReactMouseEvent): void {
  if (!first.detail) return; // pressed from the keyboard
  const { clientX, clientY } = first;
  const swallow = (event: MouseEvent) => {
    if (Math.hypot(event.clientX - clientX, event.clientY - clientY) > 30) return;
    if (event.target instanceof Element && event.target.closest(".library-error")) return; // a new notice took its place
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener("click", swallow, true);
  window.setTimeout(() => window.removeEventListener("click", swallow, true), 500);
}

/** Why the last action failed. It takes no room in the list, so no song moves, and stays until it is closed. Holds no state. */
export function LibraryErrorNotice({ noticeRef, text, floating, onRetry, onDismiss }: LibraryErrorNoticeProps) {
  return (
    <div className={`notice error${floating ? " library-error" : ""}`} role="alert" ref={noticeRef}>
      <span>{text}</span>
      {onRetry && <button type="button" className="notice-retry" onClick={(event) => { swallowSecondTap(event); onRetry(); }}>重試</button>}
      <button type="button" className="notice-dismiss" aria-label="關閉訊息" onClick={(event) => { swallowSecondTap(event); onDismiss(); }}>×</button>
    </div>
  );
}

/**
 * Put a floating notice at the foot of the screen, or at the top while it covers less of the song it is about there.
 * The top is where the header is once the list is scrolled back, so it does not stay there longer than it has to.
 * Looks again whenever the list is scrolled or the screen changes size or is turned, for as long as the notice is up.
 * Returns what stops it from looking.
 */
export function keepLibraryErrorPlaced(notice: HTMLElement, songId?: string): () => void {
  const look = () => place(notice, songId);
  window.addEventListener("scroll", look, { passive: true });
  window.addEventListener("resize", look);
  look();
  return () => {
    window.removeEventListener("scroll", look);
    window.removeEventListener("resize", look);
  };
}

function place(notice: HTMLElement, songId?: string): void {
  notice.dataset.place = document.querySelector(".library-toast.show") ? "above-toast" : "bottom";
  const card = songId ? document.querySelector(`[data-song-id="${CSS.escape(songId)}"]`)?.getBoundingClientRect() : null;
  if (!card) return;
  const covered = () => {
    const box = notice.getBoundingClientRect();
    return Math.max(0, Math.min(box.bottom, card.bottom) - Math.max(box.top, card.top));
  };
  const below = covered();
  if (!below) return;
  const foot = notice.dataset.place;
  notice.dataset.place = "top";
  if (covered() >= below) notice.dataset.place = foot;
}
