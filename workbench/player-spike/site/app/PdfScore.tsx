"use client";
/* Rasterized local scans are the intentional stable iPad path, so this renders plain <img> elements. */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import {
  canSwipePage,
  computeHorizontalFollowTarget,
  computeVerticalFollowTarget,
  detectPageSwipe,
  findSystemForMeasure,
  placeHalfPageTurn,
  shouldTrackSwipePointer,
  type HalfPagePlan,
  type HalfPageTurn,
  type PagePoint,
  type PageSpan,
  type PageTurnCommand,
  type SwipeStart,
} from "./pageTurn";
import { edgeOnPage, whiteOnPage } from "./pageInk";
import { createRenderLedger, pageScrollToShow, pdfRenderScale, scrollMeasureIntoView } from "./scoreZoom";
import { loopMeasureAttributes, measureLabel, type DevBoxLayer, type ScoreLoopMarks } from "./measureBoxes";
import type { MeasureRect } from "./testSong";

type PageLoadStatus = "loading" | "loaded" | "error";

type PdfScoreProps = {
  pdfUrl: string;
  pageUrls?: string[];
  measures: MeasureRect[];
  currentMeasureId: string;
  currentMeasureNumber?: number;
  loopMarks?: ScoreLoopMarks | null;
  /** The line that shows where playback is; it goes into the box of the current measure. */
  playheadLine?: ReactNode;
  displayMode: "page" | "continuous";
  /** `upcoming`: tapped on a page shown before playback reaches it. */
  onMeasureClick: (measureId: string, upcoming?: boolean) => void;
  pageNumber?: number;
  pagerHost?: HTMLDivElement | null;
  overlayHost?: HTMLDivElement | null;
  /** Whether to render flanking left/right page buttons in whole-page mode (omitted on phones). */
  showSideButtons?: boolean;
  /** Include inline prev/next buttons inside the pager bar (used by the mobile footer bar). */
  inlinePageButtons?: boolean;
  onPageCount?: (count: number) => void;
  /** Called once the initial page image/PDF finishes loading (or fails) so audio preload does not contend with it. */
  onInitialPageReady?: () => void;
  /** Percent (75, 100, 125, 150). CSS sizes the page boxes; here it re-centres the current bar and sizes PDF canvases for the zoomed box. */
  zoom?: number;
  /** Developer mode: measure outlines to draw over each page, under the tap targets and the playing highlight. */
  devBoxes?: DevBoxLayer[];
  isPlaying?: boolean;
  /** Monotonic signal incremented on manual measure navigation, seek, restart, or Play to clear overrides/paused follow. */
  followRevision?: number;
  /** Keyboard / pedal page-turn command from PracticePlayer. */
  pageTurnCommand?: PageTurnCommand;
  /** While playing in whole-page mode: the upcoming page to show above the systems still being played (page images only). */
  halfPageTurn?: HalfPagePlan | null;
  /** The look-ahead this page will have: its pictures are read before it is due. */
  nextHalfPageTurn?: HalfPagePlan | null;
};

const nowMs = (): number => (
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
);

const measureIds = (measure: MeasureRect): string[] => measure.printedMeasureIds ?? [measure.printedMeasureId];
const isActiveMeasure = (measure: MeasureRect, currentMeasureId: string): boolean => (
  measureIds(measure).includes(currentMeasureId)
);
const activeMeasureSelector = (currentMeasureId: string): string => `[data-measure-ids~="${currentMeasureId}"]`;
const isViewportScrollable = (viewport: HTMLElement): boolean => (
  viewport.scrollHeight > viewport.clientHeight + 2 || viewport.scrollWidth > viewport.clientWidth + 2
);
/**
 * CSS cannot read an image's shape, so the page box is told its own (--page-aspect). A zoomed page
 * is sized from it and the slot's size, not from how many pixels the picture happens to have.
 */
const noteAspect = (box: HTMLElement | null | undefined, width: number, height: number): void => {
  if (width > 0 && height > 0) box?.style?.setProperty("--page-aspect", String(width / height));
};

function scrollContinuousMeasureIntoView(
  hotspot: Element,
  viewport: HTMLElement,
  measures: ReadonlyArray<MeasureRect>,
  currentMeasureId: string,
  zoom?: number,
  behavior: "smooth" | "instant" = "smooth",
): boolean {
  const area = viewport.getBoundingClientRect?.();
  if (!area) return false;
  const viewTop = area.top + (viewport.clientTop ?? 0);
  const viewLeft = area.left + (viewport.clientLeft ?? 0);
  const viewHeight = viewport.clientHeight;
  const viewWidth = viewport.clientWidth;
  const maxScrollTop = Math.max(0, viewport.scrollHeight - viewHeight);
  const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewWidth);

  const system = findSystemForMeasure(measures, currentMeasureId);
  const pageBox = typeof hotspot.closest === "function" ? hotspot.closest<HTMLElement>(".pdf-page") : null;
  const pageRect = pageBox?.getBoundingClientRect?.();
  const hotspotRect = hotspot.getBoundingClientRect();

  const systemTop = system && pageRect && pageRect.height > 0
    ? pageRect.top + system.top * pageRect.height
    : hotspotRect.top;
  const systemBottom = system && pageRect && pageRect.height > 0
    ? pageRect.top + system.bottom * pageRect.height
    : hotspotRect.bottom;

  const nextTop = computeVerticalFollowTarget({
    currentScrollTop: viewport.scrollTop,
    systemTop,
    systemBottom,
    viewTop,
    viewHeight,
    maxScrollTop,
  });
  const nextLeft = zoom !== undefined && zoom !== 100
    ? computeHorizontalFollowTarget({
      currentScrollLeft: viewport.scrollLeft,
      boxLeft: hotspotRect.left,
      boxRight: hotspotRect.right,
      viewLeft,
      viewWidth,
      maxScrollLeft,
    })
    : null;

  let scrolled = false;
  if (nextTop !== null || nextLeft !== null) {
    viewport.scrollTo({
      top: nextTop ?? viewport.scrollTop,
      left: nextLeft ?? viewport.scrollLeft,
      behavior,
    });
    scrolled = true;
  }
  if (
    viewport.closest?.("[data-layout]")?.getAttribute("data-layout") === "desktop"
    && typeof window !== "undefined"
    && typeof window.scrollBy === "function"
  ) {
    const shown = viewport.getBoundingClientRect();
    const move = pageScrollToShow(shown.top, shown.bottom, window.innerHeight);
    if (move !== 0) window.scrollBy({ top: move, behavior });
  }
  return scrolled;
}

/**
 * The developer-mode outlines of one page, each with its measure number (or range). Drawn as the first child of
 * the measure layer and with pointer-events: none, so the hotspots after it paint on top, take every tap and keep
 * their highlight, and keep their place among their siblings.
 */
function DevBoxOverlay({ layers, pageIndex }: { layers?: DevBoxLayer[]; pageIndex: number }) {
  if (!layers?.length) return null;
  return (
    <div className="dev-box-layer" data-dev-view="measure-boxes" aria-hidden="true">
      {layers.flatMap((layer) => layer.boxes.filter((box) => box.pageIndex === pageIndex).map((box) => (
        <div
          key={`${layer.side}:${box.key}`}
          className={`dev-box is-${layer.side}${box.changed ? " is-changed" : ""}`}
          data-dev-box={box.label}
          style={{
            left: `${box.rect.x * 100}%`, top: `${box.rect.y * 100}%`,
            width: `${box.rect.width * 100}%`, height: `${box.rect.height * 100}%`,
          }}
        >
          <span className="dev-box-label">{box.label}</span>
        </div>
      )))}
    </div>
  );
}

function SidePageButtons({
  host,
  activePageIndex,
  totalPages,
  isPlaying,
  onSelectPage,
}: {
  host?: HTMLDivElement | null;
  activePageIndex: number;
  totalPages: number;
  isPlaying?: boolean;
  onSelectPage: (pageIndex: number) => void;
}) {
  const buttons = (
    <div className="page-side-buttons">
      <button
        type="button"
        className={`page-side-button is-prev${isPlaying ? " is-playing" : ""}`}
        aria-label="上一頁"
        disabled={activePageIndex <= 0}
        onClick={(event) => {
          if (event?.detail > 0) event.currentTarget?.blur?.();
          onSelectPage(Math.max(0, activePageIndex - 1));
        }}
      >
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 5l-7 7 7 7" />
        </svg>
      </button>
      <button
        type="button"
        className={`page-side-button is-next${isPlaying ? " is-playing" : ""}`}
        aria-label="下一頁"
        disabled={activePageIndex >= totalPages - 1}
        onClick={(event) => {
          if (event?.detail > 0) event.currentTarget?.blur?.();
          onSelectPage(Math.min(totalPages - 1, activePageIndex + 1));
        }}
      >
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 5l7 7-7 7" />
        </svg>
      </button>
    </div>
  );
  return host ? createPortal(buttons, host) : buttons;
}

function PageTurnBar({
  host,
  inlinePageButtons,
  activePageIndex,
  measurePageIndex,
  totalPages,
  isPlaying,
  onSelectPage,
  onReturnToPlaying,
}: {
  host?: HTMLDivElement | null;
  inlinePageButtons?: boolean;
  activePageIndex: number;
  measurePageIndex: number;
  totalPages: number;
  isPlaying?: boolean;
  onSelectPage: (pageIndex: number) => void;
  onReturnToPlaying: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const isViewingOtherPage = activePageIndex !== measurePageIndex;

  const closeMenu = useCallback((refocus: boolean) => {
    setMenuOpen(false);
    if (refocus) pillRef.current?.focus?.({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!menuOpen || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault?.();
      event.stopPropagation?.();
      closeMenu(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeMenu, menuOpen]);

  const bar = (
    <div className={`page-turn-bar${inlinePageButtons ? " is-footer" : ""}`} role="navigation" aria-label="分頁切換">
      <div className="page-turn-core">
        {inlinePageButtons && (
          <button
            type="button"
            className="page-turn-step"
            aria-label="上一頁"
            disabled={activePageIndex <= 0}
            onClick={(event) => {
              if (event?.detail > 0) event.currentTarget?.blur?.();
              setMenuOpen(false);
              onSelectPage(Math.max(0, activePageIndex - 1));
            }}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 5l-7 7 7 7" />
            </svg>
          </button>
        )}
        <div className="page-turn-anchor">
          <button
            type="button"
            ref={pillRef}
            className="page-turn-pill"
            aria-label={`第 ${activePageIndex + 1} / ${totalPages} 頁，切換頁面`}
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            onClick={(event) => {
              if (event?.detail > 0) event.currentTarget?.blur?.();
              setMenuOpen((open) => !open);
            }}
          >
            {`${activePageIndex + 1} / ${totalPages}`}
          </button>
          {menuOpen && (
            <>
              <div className="popover-scrim" role="presentation" onClick={() => closeMenu(true)} />
              <div id={menuId} className="page-jump-menu" role="listbox" aria-label="選擇頁碼">
                {Array.from({ length: totalPages }, (_, pageIndex) => {
                  const isCurrent = pageIndex === activePageIndex;
                  const isPlayingPage = pageIndex === measurePageIndex && pageIndex !== activePageIndex;
                  return (
                    <button
                      type="button"
                      key={pageIndex}
                      role="option"
                      aria-selected={isCurrent}
                      className={`page-jump-item${isCurrent ? " is-current" : ""}${isPlayingPage ? " is-playing-page" : ""}`}
                      onClick={(event) => {
                        const pointerClick = Boolean(event?.detail && event.detail > 0);
                        if (pointerClick) event.currentTarget?.blur?.();
                        setMenuOpen(false);
                        onSelectPage(pageIndex);
                        if (!pointerClick) pillRef.current?.focus?.({ preventScroll: true });
                      }}
                    >
                      <span>{`第 ${pageIndex + 1} 頁`}</span>
                      {isCurrent && <span className="page-jump-badge">正在看</span>}
                      {isPlayingPage && <span className="page-jump-badge is-playing">{isPlaying ? "播放中" : "播放位置"}</span>}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
        {inlinePageButtons && (
          <button
            type="button"
            className="page-turn-step"
            aria-label="下一頁"
            disabled={activePageIndex >= totalPages - 1}
            onClick={(event) => {
              if (event?.detail > 0) event.currentTarget?.blur?.();
              setMenuOpen(false);
              onSelectPage(Math.min(totalPages - 1, activePageIndex + 1));
            }}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 5l7 7-7 7" />
            </svg>
          </button>
        )}
      </div>
      <div className="page-return-slot">
        <span className="page-return-sizer" aria-hidden="true">
          <span className="page-return-dot" />
          <span>{`回第 ${totalPages} 頁`}</span>
        </span>
        {isViewingOtherPage && (
          <button
            type="button"
            className={`page-return-button${isPlaying ? " is-playing" : ""}`}
            aria-label={`回第 ${measurePageIndex + 1} 頁${isPlaying ? "（播放中）" : ""}`}
            onClick={(event) => {
              if (event?.detail > 0) event.currentTarget?.blur?.();
              setMenuOpen(false);
              onReturnToPlaying();
            }}
          >
            {isPlaying && <span className="page-return-dot" aria-hidden="true" />}
            <span>{`回第 ${measurePageIndex + 1} 頁`}</span>
          </button>
        )}
      </div>
    </div>
  );
  // Keep manual turns and preloading owned by the score, even when the controls share the toolbar.
  return host ? createPortal(bar, host) : bar;
}

/** The paper of the page shown early ends at the split; its page number stands beside it, and may reach lower. */
function paperClip(split: number): string {
  const beside = "calc(100% + 64px)";
  return `polygon(0% 0%, ${beside} 0%, ${beside} 100%, 100% 100%, 100% ${split * 100}%, 0% ${split * 100}%)`;
}

/** The page buttons stand halfway down beside the paper: near them the page number moves out of their way, under the line or a little up. */
function besidePageButton(split: number): string {
  if (split < 0.4 || split >= 0.66) return "";
  return split < 0.5 ? " is-raised" : " is-lowered";
}

/** What shows of the page picture shown early: down to a straight line, or to a stepped one between its marks. */
function upcomingClip({ revealTo, edge }: HalfPageTurn): string {
  if (!edge) return `inset(0 0 ${(1 - revealTo) * 100}% 0)`;
  const corners = edge.map(({ x, y }) => `${x * 100}% ${y * 100}%`).reverse();
  return `polygon(0% 0%, 100% 0%, ${corners.join(", ")})`;
}

function FollowReturnButton({
  host,
  measureNumber,
  onReturn,
}: {
  host?: HTMLDivElement | null;
  measureNumber?: number;
  onReturn: () => void;
}) {
  const label = measureNumber !== undefined && measureNumber >= 0
    ? `回到播放中（${measureLabel(measureNumber)}）`
    : "回到播放中";
  const button = (
    <button
      type="button"
      className="follow-return-button"
      onClick={(event) => {
        if (event?.detail > 0) event.currentTarget?.blur?.();
        onReturn();
      }}
    >
      {label}
    </button>
  );
  return host ? createPortal(button, host) : button;
}

function usePageSwipe({
  enabled,
  activePageIndex,
  pageCount,
  onSelectPage,
}: {
  enabled: boolean;
  activePageIndex: number;
  pageCount: number;
  onSelectPage: (pageIndex: number) => void;
}) {
  const activePointersRef = useRef<Set<number>>(new Set());
  const swipeStartRef = useRef<SwipeStart | null>(null);
  const multiTouchCancelledRef = useRef(false);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled) return;
    if (event.pointerType !== "touch") return;
    activePointersRef.current.add(event.pointerId);
    if (activePointersRef.current.size > 1) {
      swipeStartRef.current = null;
      multiTouchCancelledRef.current = true;
      return;
    }
    if (!shouldTrackSwipePointer(event)) return;
    multiTouchCancelledRef.current = false;
    swipeStartRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp || nowMs(),
    };
  }, [enabled]);

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") return;
    activePointersRef.current.delete(event.pointerId);
    if (multiTouchCancelledRef.current) {
      if (activePointersRef.current.size === 0) multiTouchCancelledRef.current = false;
      swipeStartRef.current = null;
      return;
    }
    const start = swipeStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    swipeStartRef.current = null;
    if (!enabled) return;
    const direction = detectPageSwipe(start, {
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp || nowMs(),
    });
    if (direction === "next" && activePageIndex < pageCount - 1) {
      onSelectPage(activePageIndex + 1);
    } else if (direction === "prev" && activePageIndex > 0) {
      onSelectPage(activePageIndex - 1);
    }
  }, [activePageIndex, enabled, onSelectPage, pageCount]);

  const onPointerCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") return;
    activePointersRef.current.delete(event.pointerId);
    if (swipeStartRef.current?.pointerId === event.pointerId) swipeStartRef.current = null;
    if (activePointersRef.current.size === 0) multiTouchCancelledRef.current = false;
  }, []);

  return { onPointerDown, onPointerUp, onPointerCancel };
}

function useManualScrollPause({
  active,
  documentRef,
  programmaticScrollUntilRef,
  onPause,
}: {
  active: boolean;
  documentRef: { current: HTMLDivElement | null };
  programmaticScrollUntilRef: { current: number };
  onPause: () => void;
}) {
  useEffect(() => {
    if (!active) return;
    const viewport = documentRef.current?.closest?.(".score-viewport") as HTMLElement | null;
    if (!viewport || typeof viewport.addEventListener !== "function") return;
    let touchStart: { x: number; y: number } | null = null;
    let scrollbarDragging = false;
    let userKeyScrollUntil = 0;

    const pause = () => {
      programmaticScrollUntilRef.current = 0;
      onPause();
    };
    const onWheel = () => {
      if (isViewportScrollable(viewport)) pause();
    };
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches?.[0];
      touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!touchStart || !isViewportScrollable(viewport)) return;
      const touch = event.touches?.[0];
      if (!touch) return;
      if (Math.hypot(touch.clientX - touchStart.x, touch.clientY - touchStart.y) > 6) {
        pause();
      }
    };
    const onTouchEnd = () => { touchStart = null; };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target !== viewport) return;
      const rect = viewport.getBoundingClientRect();
      if (event.clientX >= rect.left + viewport.clientWidth || event.clientY >= rect.top + viewport.clientHeight) {
        scrollbarDragging = true;
      }
    };
    const onPointerEnd = () => { scrollbarDragging = false; };
    const onScroll = () => {
      if (scrollbarDragging) {
        pause();
        return;
      }
      const now = nowMs();
      if (now > programmaticScrollUntilRef.current && now <= userKeyScrollUntil) {
        pause();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const target = event.target as { tagName?: string; isContentEditable?: boolean } | null | undefined;
      const tag = target?.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      if (isViewportScrollable(viewport)) userKeyScrollUntil = nowMs() + 450;
    };

    viewport.addEventListener("wheel", onWheel, { passive: true });
    viewport.addEventListener("touchstart", onTouchStart, { passive: true });
    viewport.addEventListener("touchmove", onTouchMove, { passive: true });
    viewport.addEventListener("touchend", onTouchEnd, { passive: true });
    viewport.addEventListener("touchcancel", onTouchEnd, { passive: true });
    viewport.addEventListener("pointerdown", onPointerDown);
    viewport.addEventListener("scroll", onScroll, { passive: true });
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pointerup", onPointerEnd);
      window.addEventListener("pointercancel", onPointerEnd);
      window.addEventListener("keydown", onKeyDown);
    }
    return () => {
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("touchstart", onTouchStart);
      viewport.removeEventListener("touchmove", onTouchMove);
      viewport.removeEventListener("touchend", onTouchEnd);
      viewport.removeEventListener("touchcancel", onTouchEnd);
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("scroll", onScroll);
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("pointerup", onPointerEnd);
        window.removeEventListener("pointercancel", onPointerEnd);
        window.removeEventListener("keydown", onKeyDown);
      }
    };
  }, [active, documentRef, onPause, programmaticScrollUntilRef]);
}

function usePageTurnCommand({
  command,
  displayMode,
  pageNumber,
  activePageIndex,
  pageCount,
  documentRef,
  programmaticScrollUntilRef,
  onSelectPage,
  onPauseFollow,
}: {
  command?: PageTurnCommand;
  displayMode: "page" | "continuous";
  pageNumber?: number;
  activePageIndex: number;
  pageCount: number;
  documentRef: { current: HTMLDivElement | null };
  programmaticScrollUntilRef: { current: number };
  onSelectPage: (pageIndex: number) => void;
  onPauseFollow: () => void;
}) {
  const lastSeqRef = useRef(0);
  useEffect(() => {
    if (!command || command.seq === lastSeqRef.current) return;
    lastSeqRef.current = command.seq;
    if (pageNumber !== undefined) return;
    if (displayMode === "page") {
      if (pageCount <= 1) return;
      const nextPage = command.direction === "next"
        ? Math.min(pageCount - 1, activePageIndex + 1)
        : Math.max(0, activePageIndex - 1);
      if (nextPage !== activePageIndex) onSelectPage(nextPage);
      return;
    }
    const viewport = documentRef.current?.closest?.(".score-viewport") as HTMLElement | null;
    if (!viewport || typeof viewport.scrollTo !== "function") return;
    const step = Math.round(viewport.clientHeight * 0.85) * (command.direction === "next" ? 1 : -1);
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const nextTop = Math.min(Math.max(0, viewport.scrollTop + step), maxScrollTop);
    programmaticScrollUntilRef.current = nowMs() + 900;
    viewport.scrollTo({ top: nextTop, behavior: "smooth" });
    onPauseFollow();
  }, [activePageIndex, command, displayMode, documentRef, onPauseFollow, onSelectPage, pageCount, pageNumber, programmaticScrollUntilRef]);
}

function RasterScore({ pageUrls, followRevision = 0, ...props }: PdfScoreProps & { pageUrls: string[] }) {
  const pagesKey = pageUrls.join("|");
  const pageCount = pageUrls.length;
  const activeMeasure = props.measures.find((measure) => isActiveMeasure(measure, props.currentMeasureId));
  const measurePageIndex = activeMeasure
    ? Math.max(0, Math.min(pageCount - 1, activeMeasure.pageIndex))
    : 0;
  const initialPageIndex = props.pageNumber !== undefined
    ? Math.max(0, Math.min(pageCount - 1, props.pageNumber - 1))
    : measurePageIndex;

  const [prevPagesKey, setPrevPagesKey] = useState(pagesKey);
  const [prevDisplayMode, setPrevDisplayMode] = useState(props.displayMode);
  const [prevFollowRevision, setPrevFollowRevision] = useState(followRevision);
  const [pageOverride, setPageOverride] = useState<{ forMeasurePage: number; forFollowRevision: number; page: number } | null>(null);
  const [followPaused, setFollowPaused] = useState(false);
  const [pageStatuses, setPageStatuses] = useState<Record<number, PageLoadStatus>>({});
  const [retryCounts, setRetryCounts] = useState<Record<number, number>>({});
  // Where each planned look-ahead splits its two pages, once their pictures have been read; null where they turn whole.
  const whitePartsRef = useRef(new Map<string, PageSpan[]>());
  const edgesRef = useRef(new Map<string, PagePoint[] | null>());
  const [placedTurns, setPlacedTurns] = useState<Record<string, HalfPageTurn | null>>({});
  const [visitedPages, setVisitedPages] = useState<number[]>(() => (
    props.displayMode === "continuous" && props.pageNumber === undefined
      ? pageUrls.map((_, index) => index)
      : [initialPageIndex]
  ));

  const documentRef = useRef<HTMLDivElement | null>(null);
  const imgNodesRef = useRef<Record<string, HTMLImageElement | null>>({});
  const slotNodesRef = useRef<Record<string, HTMLDivElement | null>>({});
  const programmaticScrollUntilRef = useRef(0);

  if (prevPagesKey !== pagesKey) {
    setPrevPagesKey(pagesKey);
    setPageOverride(null);
    setFollowPaused(false);
    setPageStatuses({});
    setRetryCounts({});
    setPlacedTurns({});
    setVisitedPages(
      props.displayMode === "continuous" && props.pageNumber === undefined
        ? pageUrls.map((_, index) => index)
        : [initialPageIndex],
    );
  }

  if (prevDisplayMode !== props.displayMode) {
    setPrevDisplayMode(props.displayMode);
    setFollowPaused(false);
    if (props.displayMode === "continuous") {
      setPageOverride(null);
      setVisitedPages(pageUrls.map((_, index) => index));
    }
  }

  if (prevFollowRevision !== followRevision) {
    setPrevFollowRevision(followRevision);
    setPageOverride(null);
    setFollowPaused(false);
  }

  const effectiveOverride = (
    prevPagesKey === pagesKey
    && props.displayMode === "page"
    && pageOverride
    && pageOverride.forMeasurePage === measurePageIndex
    && pageOverride.forFollowRevision === followRevision
  ) ? pageOverride : null;
  const activePageIndex = effectiveOverride
    ? Math.max(0, Math.min(pageCount - 1, effectiveOverride.page))
    : measurePageIndex;
  const currentPageIndex = props.pageNumber !== undefined
    ? Math.max(0, Math.min(pageCount - 1, props.pageNumber - 1))
    : activePageIndex;

  const effectiveStatuses: Record<number, PageLoadStatus> = prevPagesKey === pagesKey ? pageStatuses : {};
  const effectiveRetryCounts: Record<number, number> = prevPagesKey === pagesKey ? retryCounts : {};
  const currentPageStatus: PageLoadStatus = effectiveStatuses[currentPageIndex] ?? "loading";
  // Preload the next page once the current one finishes loading so the first crossing has no stall.
  const preloadPageIndex = props.pageNumber === undefined
    && props.displayMode === "page"
    && currentPageStatus === "loaded"
    && currentPageIndex + 1 < pageCount
    ? currentPageIndex + 1
    : null;
  // Looking at another page puts the look-ahead away; so does a page whose picture is not ready yet.
  const upcomingTurn = props.displayMode === "page" && props.pageNumber === undefined && !effectiveOverride
    && props.halfPageTurn && props.halfPageTurn.pageIndex !== currentPageIndex && props.halfPageTurn.pageIndex < pageCount
    ? props.halfPageTurn
    : null;
  const plannedNext = props.displayMode === "page" && currentPageStatus === "loaded" && props.nextHalfPageTurn
    && props.nextHalfPageTurn.fromPage === currentPageIndex && props.nextHalfPageTurn.pageIndex < pageCount
    ? props.nextHalfPageTurn
    : null;
  const readyTurn = upcomingTurn && currentPageStatus === "loaded" && effectiveStatuses[upcomingTurn.pageIndex] === "loaded"
    ? upcomingTurn
    : null;
  const halfTurn = readyTurn && prevPagesKey === pagesKey ? placedTurns[readyTurn.key] ?? null : null;

  const effectiveVisitedPages = prevPagesKey === pagesKey
    ? (() => {
      // A repeat can lead to a page that is neither the next one nor seen before.
      const wanted = new Set([currentPageIndex, preloadPageIndex, (upcomingTurn ?? plannedNext)?.pageIndex ?? null]);
      const missing = [...wanted].filter((index): index is number => (
        index !== null && !visitedPages.includes(index)
      ));
      return missing.length ? [...visitedPages, ...missing].sort((a, b) => a - b) : visitedPages;
    })()
    : [currentPageIndex];

  if (prevPagesKey === pagesKey && effectiveVisitedPages !== visitedPages) {
    setVisitedPages(effectiveVisitedPages);
  }

  const pages = props.pageNumber !== undefined
    ? [currentPageIndex]
    : props.displayMode === "page"
      ? effectiveVisitedPages
      : pageUrls.map((_, pageIndex) => pageIndex);
  const mountedPagesKey = pages.join(",");
  // Stacked pages (fit width) start as placeholders and take their real height as they load, which moves
  // everything below them: the current bar is centred again each time another page settles.
  const settledPages = props.displayMode === "continuous"
    ? pages.filter((pageIndex) => (effectiveStatuses[pageIndex] ?? "loading") !== "loading").length
    : 0;

  const selectPage = useCallback((nextPage: number) => {
    const clamped = Math.max(0, Math.min(pageCount - 1, nextPage));
    // Turning back to the page being played is following it again.
    setPageOverride(clamped === measurePageIndex ? null : { forMeasurePage: measurePageIndex, forFollowRevision: followRevision, page: clamped });
    setVisitedPages((prev) => (prev.includes(clamped) ? prev : [...prev, clamped].sort((a, b) => a - b)));
  }, [followRevision, measurePageIndex, pageCount]);

  const returnToPlaying = useCallback(() => {
    setPageOverride(null);
    setFollowPaused(false);
  }, []);

  const pauseFollow = useCallback(() => {
    setFollowPaused(true);
  }, []);

  const markPageStatus = useCallback((pageIndex: number, nextStatus: PageLoadStatus) => {
    setPageStatuses((prev) => (prev[pageIndex] === nextStatus ? prev : { ...prev, [pageIndex]: nextStatus }));
  }, []);

  const initialReadyKeyRef = useRef<string | null>(null);
  const onInitialPageReady = props.onInitialPageReady;
  useEffect(() => {
    if (!onInitialPageReady) return;
    if (currentPageStatus !== "loaded" && currentPageStatus !== "error") return;
    if (initialReadyKeyRef.current === pagesKey) return;
    initialReadyKeyRef.current = pagesKey;
    onInitialPageReady();
  }, [currentPageStatus, onInitialPageReady, pagesKey]);

  const syncImageState = useCallback((pageIndex: number, img: HTMLImageElement | null) => {
    if (!img || !img.complete) return;
    noteAspect(img.parentElement, img.naturalWidth, img.naturalHeight);
    markPageStatus(pageIndex, img.naturalWidth > 0 ? "loaded" : "error");
  }, [markPageStatus]);

  const retryPage = useCallback((pageIndex: number) => {
    delete imgNodesRef.current[`${pagesKey}:${pageIndex}`];
    setPageStatuses((prev) => {
      if (!(pageIndex in prev)) return prev;
      const next = { ...prev };
      delete next[pageIndex];
      return next;
    });
    setRetryCounts((prev) => ({ ...prev, [pageIndex]: (prev[pageIndex] ?? 0) + 1 }));
  }, [pagesKey]);

  const imgRefCallbacks = useMemo(
    () => Array.from({ length: pageCount }, (_, pageIndex) => (node: HTMLImageElement | null) => {
      const nodeKey = `${pagesKey}:${pageIndex}`;
      if (node) {
        imgNodesRef.current[nodeKey] = node;
        syncImageState(pageIndex, node);
      } else {
        delete imgNodesRef.current[nodeKey];
      }
    }),
    [pageCount, pagesKey, syncImageState],
  );

  const slotRefCallbacks = useMemo(
    () => Array.from({ length: pageCount }, (_, pageIndex) => (node: HTMLDivElement | null) => {
      const nodeKey = `${pagesKey}:${pageIndex}`;
      if (node) {
        slotNodesRef.current[nodeKey] = node;
      } else {
        delete slotNodesRef.current[nodeKey];
      }
    }),
    [pageCount, pagesKey],
  );

  // Safari/WebKit MemoryCache hits can resolve <img> synchronously without firing onLoad.
  // imgRefCallbacks checks img.complete immediately on DOM commit; this microtask recheck
  // catches any cached completion settled right after commit without synchronous effect setState.
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      for (const rawIndex of mountedPagesKey.split(",")) {
        if (!rawIndex) continue;
        const pageIndex = Number(rawIndex);
        if (pageStatuses[pageIndex]) continue;
        syncImageState(pageIndex, imgNodesRef.current[`${pagesKey}:${pageIndex}`] ?? null);
      }
    });
    return () => { cancelled = true; };
  }, [mountedPagesKey, pageStatuses, pagesKey, syncImageState]);

  const planToPlace = readyTurn ?? (
    plannedNext && effectiveStatuses[plannedNext.pageIndex] === "loaded" ? plannedNext : null
  );
  useEffect(() => {
    if (!planToPlace || planToPlace.key in placedTurns) return;
    const parts = [
      ...planToPlace.currentGaps.map((part) => ({ pageIndex: planToPlace.fromPage, part })),
      ...planToPlace.upcomingGaps.map((part) => ({ pageIndex: planToPlace.pageIndex, part })),
    ];
    const keyOf = (pageIndex: number, part: PageSpan) => `${pagesKey}:${pageIndex}:${part.from}:${part.to}`;
    let timer = 0;
    // One strip of a page at a time: reading them all at once would hold up the playhead.
    const readNext = () => {
      const next = parts.find(({ pageIndex, part }) => !whitePartsRef.current.has(keyOf(pageIndex, part)));
      if (next) {
        const image = imgNodesRef.current[`${pagesKey}:${next.pageIndex}`];
        whitePartsRef.current.set(keyOf(next.pageIndex, next.part), image ? whiteOnPage(image, next.part) : []);
        timer = window.setTimeout(readNext, 0);
        return;
      }
      const uneven = planToPlace.upcomingGaps.find((part) => {
        const key = keyOf(planToPlace.pageIndex, part);
        return whitePartsRef.current.get(key)?.length === 0 && !edgesRef.current.has(key);
      });
      if (uneven) {
        const image = imgNodesRef.current[`${pagesKey}:${planToPlace.pageIndex}`];
        edgesRef.current.set(keyOf(planToPlace.pageIndex, uneven), image ? edgeOnPage(image, uneven) : null);
        timer = window.setTimeout(readNext, 0);
        return;
      }
      const placed = placeHalfPageTurn(
        planToPlace,
        (pageIndex, part) => whitePartsRef.current.get(keyOf(pageIndex, part)) ?? [],
        (pageIndex, part) => edgesRef.current.get(keyOf(pageIndex, part)) ?? null,
      );
      whitePartsRef.current.clear();
      edgesRef.current.clear();
      setPlacedTurns((prev) => ({ ...prev, [planToPlace.key]: placed }));
    };
    timer = window.setTimeout(readNext, 0);
    return () => window.clearTimeout(timer);
  }, [pagesKey, placedTurns, planToPlace]);

  useManualScrollPause({
    active: props.pageNumber === undefined && props.displayMode === "continuous",
    documentRef,
    programmaticScrollUntilRef,
    onPause: pauseFollow,
  });

  usePageTurnCommand({
    command: props.pageTurnCommand,
    displayMode: props.displayMode,
    pageNumber: props.pageNumber,
    activePageIndex,
    pageCount,
    documentRef,
    programmaticScrollUntilRef,
    onSelectPage: selectPage,
    onPauseFollow: pauseFollow,
  });

  const swipeHandlers = usePageSwipe({
    enabled: canSwipePage({
      displayMode: props.displayMode,
      pageCount,
      zoom: props.zoom,
      pageNumber: props.pageNumber,
    }),
    activePageIndex,
    pageCount,
    onSelectPage: selectPage,
  });

  const scrollStateRef = useRef({
    displayMode: props.displayMode,
    pagesKey,
    measureId: props.currentMeasureId,
    followRevision,
    settledPages,
    pendingInstant: false,
  });

  useLayoutEffect(() => {
    const prev = scrollStateRef.current;
    const modeChanged = prev.displayMode !== props.displayMode;
    const songChanged = prev.pagesKey !== pagesKey;
    const measureChanged = prev.measureId !== props.currentMeasureId || prev.followRevision !== followRevision;
    const settledChanged = prev.settledPages !== settledPages;
    const isContinuous = props.displayMode === "continuous" && props.pageNumber === undefined;
    const allPagesSettled = !isContinuous || settledPages >= pages.length;

    let pendingInstant = prev.pendingInstant;
    if (modeChanged || songChanged) {
      pendingInstant = true;
    } else if (measureChanged && !settledChanged) {
      pendingInstant = false;
    }

    prev.displayMode = props.displayMode;
    prev.pagesKey = pagesKey;
    prev.measureId = props.currentMeasureId;
    prev.followRevision = followRevision;
    prev.settledPages = settledPages;

    if (currentPageStatus !== "loaded") {
      prev.pendingInstant = pendingInstant;
      return;
    }
    if (isContinuous && followPaused) {
      prev.pendingInstant = false;
      return;
    }
    const selector = activeMeasureSelector(props.currentMeasureId);
    const activeSlot = slotNodesRef.current[`${pagesKey}:${currentPageIndex}`];
    let hotspot: Element | null | undefined;
    if (activeSlot && !activeSlot.hidden && typeof activeSlot.querySelector === "function") {
      hotspot = activeSlot.querySelector(selector);
    }
    if (!hotspot && (isContinuous || !activeSlot)) {
      const visibleSelector = `.pdf-page-slot:not(.is-hidden-page):not([hidden]) .pdf-page:not(.is-loading) ${selector}`;
      hotspot = documentRef.current?.querySelector?.(visibleSelector)
        ?? window.document?.querySelector?.(visibleSelector);
    }
    if (!hotspot) {
      prev.pendingInstant = pendingInstant;
      return;
    }
    const behavior: "smooth" | "instant" = pendingInstant ? "instant" : "smooth";
    prev.pendingInstant = pendingInstant && !allPagesSettled;
    if (isContinuous) {
      const viewport = (
        typeof hotspot.closest === "function" ? hotspot.closest<HTMLElement>(".score-viewport") : null
      ) ?? (documentRef.current?.closest?.(".score-viewport") as HTMLElement | null);
      if (viewport) {
        programmaticScrollUntilRef.current = nowMs() + 900;
        scrollContinuousMeasureIntoView(hotspot, viewport, props.measures, props.currentMeasureId, props.zoom, behavior);
        return;
      }
    }
    scrollMeasureIntoView(hotspot, props.zoom, behavior);
  }, [
    currentPageIndex,
    currentPageStatus,
    followPaused,
    followRevision,
    pages.length,
    pagesKey,
    props.currentMeasureId,
    props.displayMode,
    props.measures,
    props.pageNumber,
    props.zoom,
    settledPages,
  ]);

  const showPageControls = props.pageNumber === undefined && props.displayMode === "page" && pageUrls.length > 1;
  const showSideButtons = showPageControls && props.showSideButtons !== false;

  return (
    <div
      className={`pdf-document mode-${props.displayMode}`}
      ref={documentRef}
      {...swipeHandlers}
    >
      {showPageControls && (
        <PageTurnBar
          activePageIndex={activePageIndex}
          measurePageIndex={measurePageIndex}
          host={props.pagerHost}
          inlinePageButtons={props.inlinePageButtons}
          totalPages={pageUrls.length}
          isPlaying={props.isPlaying}
          onSelectPage={selectPage}
          onReturnToPlaying={returnToPlaying}
        />
      )}
      {showSideButtons && (
        <SidePageButtons
          host={props.overlayHost}
          activePageIndex={activePageIndex}
          totalPages={pageUrls.length}
          isPlaying={props.isPlaying}
          onSelectPage={selectPage}
        />
      )}
      {props.pageNumber === undefined && props.displayMode === "continuous" && followPaused && (
        <FollowReturnButton
          host={props.pagerHost}
          measureNumber={props.currentMeasureNumber}
          onReturn={returnToPlaying}
        />
      )}
      {pages.map((pageIndex) => {
        const pageUrl = pageUrls[pageIndex];
        const status: PageLoadStatus = effectiveStatuses[pageIndex] ?? "loading";
        const pageRetryCount = effectiveRetryCounts[pageIndex] ?? 0;
        const upcoming = halfTurn?.pageIndex === pageIndex ? halfTurn : null;
        const isHidden = props.pageNumber === undefined && props.displayMode === "page" && pageIndex !== currentPageIndex && !upcoming;
        const isLoading = status === "loading";
        const isError = status === "error";

        return (
          <div
            className={`pdf-page-slot${isHidden ? " is-hidden-page" : ""}${upcoming ? " is-upcoming-page" : ""}`}
            hidden={isHidden || undefined}
            aria-hidden={isHidden || undefined}
            ref={slotRefCallbacks[pageIndex]}
            key={`${pageIndex}-${pageUrl}`}
          >
            {!isHidden && isError ? (
              <div className="score-error" role="alert">
                <p>樂譜圖片載入失敗，請確認網路連線後重試。</p>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => retryPage(pageIndex)}
                >重新載入樂譜</button>
              </div>
            ) : null}
            {!isHidden && isLoading ? (
              <div className="score-loading" role="status"><span />正在載入樂譜…</div>
            ) : null}
            {!isError ? (
              <div
                className={`pdf-page image-score-page${isLoading ? " is-loading" : ""}`}
                data-page={pageIndex + 1}
                aria-hidden={isLoading || undefined}
                style={upcoming ? { clipPath: paperClip(upcoming.split) } : undefined}
              >
                <img
                  key={`${pageUrl}-${pageRetryCount}`}
                  ref={imgRefCallbacks[pageIndex]}
                  src={pageUrl}
                  alt={`樂譜第 ${pageIndex + 1} 頁`}
                  style={upcoming ? { clipPath: upcomingClip(upcoming) } : undefined}
                  onLoad={(event) => {
                    const img = event?.currentTarget;
                    if (img) noteAspect(img.parentElement, img.naturalWidth, img.naturalHeight);
                    markPageStatus(pageIndex, "loaded");
                  }}
                  onError={() => markPageStatus(pageIndex, "error")}
                />
                {!isLoading && (
                  <div className="measure-layer">
                    <DevBoxOverlay layers={props.devBoxes} pageIndex={pageIndex} />
                    {props.measures.filter((measure) => {
                      if (measure.pageIndex !== pageIndex) return false;
                      // Only what shows can be tapped or reached with the keyboard.
                      const middle = measure.rect.y + measure.rect.height / 2;
                      if (upcoming) return middle < upcoming.revealTo;
                      return !halfTurn || pageIndex !== currentPageIndex || middle > halfTurn.split;
                    }).map((measure) => {
                      const active = isActiveMeasure(measure, props.currentMeasureId);
                      return (
                        <button
                          type="button"
                          className={`measure-hotspot${active ? " is-current" : ""}`}
                          data-measure-id={measure.printedMeasureId}
                          data-measure-ids={measureIds(measure).join(" ")}
                          {...loopMeasureAttributes(props.loopMarks, measureIds(measure))}
                          key={measure.printedMeasureId}
                          style={{
                            left: `${measure.rect.x * 100}%`, top: `${measure.rect.y * 100}%`,
                            width: `${measure.rect.width * 100}%`, height: `${measure.rect.height * 100}%`,
                          }}
                          onClick={(event) => {
                            if (event?.detail > 0) event.currentTarget?.blur?.();
                            props.onMeasureClick(measure.printedMeasureId, Boolean(upcoming));
                          }}
                          aria-label={`跳到${measureLabel(measure.printedNumber)}`}
                        >
                          {active && props.playheadLine}
                        </button>
                      );
                    })}
                  </div>
                )}
                {upcoming && (
                  <div className={`half-turn-divider${besidePageButton(upcoming.split)}`} style={{ top: `${upcoming.split * 100}%` }}>
                    <span><i aria-hidden="true">▲</i><span>第 <b>{pageIndex + 1}</b> 頁</span></span>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function PdfPage({
  document,
  pageIndex,
  measures,
  currentMeasureId,
  playheadLine,
  loopMarks,
  zoomed,
  onMeasureClick,
  devBoxes,
}: {
  document: PDFDocumentProxy;
  pageIndex: number;
  measures: MeasureRect[];
  currentMeasureId: string;
  playheadLine?: ReactNode;
  loopMarks?: ScoreLoopMarks | null;
  /** Zoomed pages are sized by CSS from their own shape, so the canvas is rendered for the page box itself. */
  zoomed: boolean;
  onMeasureClick: (measureId: string) => void;
  devBoxes?: DevBoxLayer[];
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const shell = shellRef.current;
    const canvas = canvasRef.current;
    if (!shell || !canvas) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;
    const ledger = createRenderLedger();

    const render = async () => {
      const cssWidth = Math.max(300, (zoomed ? shell.clientWidth : shell.parentElement?.clientWidth) || shell.clientWidth);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const size = `${cssWidth}x${dpr}`;
      // Keep the render already made or under way at this size so ResizeObserver callbacks triggered by updating
      // canvas dimensions or aspect-ratio never cancel and restart an identical render. A size is remembered only
      // once it has rendered, so a failed or cancelled one is tried again.
      const version = ledger.start(size, true);
      if (version === null) return;
      renderTask?.cancel();
      renderTask = null;
      setStatus("loading");
      setError("");
      try {
        const page = await document.getPage(pageIndex + 1);
        const baseViewport = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: pdfRenderScale(cssWidth, dpr, baseViewport.width, baseViewport.height) });
        if (cancelled || !ledger.current(version)) return;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        shell.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
        noteAspect(shell, viewport.width, viewport.height);
        renderTask = page.render({ canvas, viewport });
        try {
          await renderTask.promise;
        } catch (reason) {
          if (!(reason instanceof Error) || reason.name !== "RenderingCancelledException") throw reason;
          return;
        }
        if (cancelled || !ledger.current(version)) return;
        ledger.finish(version, size);
        setStatus("ready");
      } catch (reason) {
        if (cancelled || !ledger.current(version)) return;
        if (reason instanceof Error && reason.name === "RenderingCancelledException") return;
        setError(reason instanceof Error ? reason.message : "無法繪製這一頁");
        setStatus("error");
      } finally {
        ledger.settle(version);
      }
    };

    const observer = new ResizeObserver(() => void render());
    observer.observe(shell.parentElement ?? shell);
    if (zoomed) observer.observe(shell);
    void render();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      observer.disconnect();
    };
  }, [document, pageIndex, zoomed, retry]);

  const isLoading = status === "loading";
  const isError = status === "error";

  return (
    <>
      {isError && (
        <div className="score-error" role="alert">
          <p>第 {pageIndex + 1} 頁載入失敗：{error}</p>
          <button
            type="button"
            className="quiet-button"
            onClick={() => {
              setError("");
              setStatus("loading");
              setRetry((current) => current + 1);
            }}
          >重新載入樂譜</button>
        </div>
      )}
      {isLoading && (
        <div className="score-loading" role="status"><span />正在載入第 {pageIndex + 1} 頁…</div>
      )}
      <div
        className={`pdf-page${isLoading ? " is-loading" : ""}`}
        ref={shellRef}
        data-page={pageIndex + 1}
        aria-hidden={isLoading || isError || undefined}
        style={isError ? { display: "none" } : undefined}
      >
        <canvas ref={canvasRef} aria-label={`樂譜第 ${pageIndex + 1} 頁`} />
      <div className="measure-layer">
        <DevBoxOverlay layers={devBoxes} pageIndex={pageIndex} />
        {measures.map((measure) => {
          const active = isActiveMeasure(measure, currentMeasureId);
          return (
            <button
              type="button"
              className={`measure-hotspot${active ? " is-current" : ""}`}
              data-measure-id={measure.printedMeasureId}
              data-measure-ids={measureIds(measure).join(" ")}
              {...loopMeasureAttributes(loopMarks, measureIds(measure))}
              key={measure.printedMeasureId}
              style={{
                left: `${measure.rect.x * 100}%`, top: `${measure.rect.y * 100}%`,
                width: `${measure.rect.width * 100}%`, height: `${measure.rect.height * 100}%`,
              }}
              onClick={(event) => {
                if (event?.detail > 0) event.currentTarget?.blur?.();
                onMeasureClick(measure.printedMeasureId);
              }}
              aria-label={`跳到${measureLabel(measure.printedNumber)}`}
            >
              {active && playheadLine}
            </button>
          );
        })}
      </div>
    </div>
    </>
  );
}

export function PdfScore(props: PdfScoreProps) {
  const rasterPages = props.pageUrls?.length
    ? props.pageUrls
    : /\.(png|jpe?g|webp)$/i.test(props.pdfUrl) ? [props.pdfUrl] : [];
  if (rasterPages.length) return <RasterScore {...props} pageUrls={rasterPages} key={rasterPages.join("|")} />;

  return <PdfDocumentScore {...props} key={props.pdfUrl} />;
}

function PdfDocumentScore({ followRevision = 0, ...props }: PdfScoreProps) {
  const { onPageCount } = props;
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [prevDisplayMode, setPrevDisplayMode] = useState(props.displayMode);
  const [prevFollowRevision, setPrevFollowRevision] = useState(followRevision);
  const [pageOverride, setPageOverride] = useState<{ forMeasurePage: number; forFollowRevision: number; page: number } | null>(null);
  const [followPaused, setFollowPaused] = useState(false);
  const documentRef = useRef<HTMLDivElement | null>(null);
  const programmaticScrollUntilRef = useRef(0);

  if (prevDisplayMode !== props.displayMode) {
    setPrevDisplayMode(props.displayMode);
    setFollowPaused(false);
    if (props.displayMode === "continuous") setPageOverride(null);
  }

  if (prevFollowRevision !== followRevision) {
    setPrevFollowRevision(followRevision);
    setPageOverride(null);
    setFollowPaused(false);
  }

  useEffect(() => {
    let cancelled = false;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        loadingTask = pdfjs.getDocument({
          url: props.pdfUrl,
          wasmUrl: "/pdfjs/wasm/",
          cMapUrl: "/pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/pdfjs/standard_fonts/",
        });
        const loaded = await loadingTask.promise;
        if (!cancelled) setDocument(loaded);
      } catch (reason) {
        if (!cancelled) {
          const raw = reason instanceof Error ? reason.message : "";
          const isNetwork = reason instanceof TypeError || /failed to fetch|load failed|network/i.test(raw);
          setError(isNetwork || !raw ? "總譜 PDF 載入失敗，請確認網路連線後重試。" : `無法開啟樂譜：${raw}`);
        }
      }
    })();
    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [props.pdfUrl, retry]);

  useEffect(() => {
    if (document) onPageCount?.(document.numPages);
  }, [document, onPageCount]);

  const pageCount = document?.numPages ?? 0;
  const activeMeasure = props.measures.find((measure) => isActiveMeasure(measure, props.currentMeasureId));
  const measurePageIndex = pageCount > 0 && activeMeasure
    ? Math.max(0, Math.min(pageCount - 1, activeMeasure.pageIndex))
    : 0;
  const effectiveOverride = (
    props.displayMode === "page"
    && pageOverride
    && pageOverride.forMeasurePage === measurePageIndex
    && pageOverride.forFollowRevision === followRevision
  ) ? pageOverride : null;
  const activePageIndex = pageCount > 0
    ? (effectiveOverride ? Math.max(0, Math.min(pageCount - 1, effectiveOverride.page)) : measurePageIndex)
    : 0;

  const selectPage = useCallback((nextPage: number) => {
    if (pageCount <= 0) return;
    const clamped = Math.max(0, Math.min(pageCount - 1, nextPage));
    setPageOverride({ forMeasurePage: measurePageIndex, forFollowRevision: followRevision, page: clamped });
  }, [followRevision, measurePageIndex, pageCount]);

  const returnToPlaying = useCallback(() => {
    setPageOverride(null);
    setFollowPaused(false);
  }, []);

  const pauseFollow = useCallback(() => {
    setFollowPaused(true);
  }, []);

  useManualScrollPause({
    active: Boolean(document) && props.pageNumber === undefined && props.displayMode === "continuous",
    documentRef,
    programmaticScrollUntilRef,
    onPause: pauseFollow,
  });

  usePageTurnCommand({
    command: props.pageTurnCommand,
    displayMode: props.displayMode,
    pageNumber: props.pageNumber,
    activePageIndex,
    pageCount,
    documentRef,
    programmaticScrollUntilRef,
    onSelectPage: selectPage,
    onPauseFollow: pauseFollow,
  });

  const swipeHandlers = usePageSwipe({
    enabled: canSwipePage({
      displayMode: props.displayMode,
      pageCount,
      zoom: props.zoom,
      pageNumber: props.pageNumber,
    }),
    activePageIndex,
    pageCount,
    onSelectPage: selectPage,
  });

  const scrollStateRef = useRef({
    displayMode: props.displayMode,
    measureId: props.currentMeasureId,
    followRevision,
    pendingInstant: false,
  });

  useLayoutEffect(() => {
    const prev = scrollStateRef.current;
    const modeChanged = prev.displayMode !== props.displayMode;
    const measureChanged = prev.measureId !== props.currentMeasureId || prev.followRevision !== followRevision;
    const pendingInstant = modeChanged ? true : (measureChanged ? false : prev.pendingInstant);
    prev.displayMode = props.displayMode;
    prev.measureId = props.currentMeasureId;
    prev.followRevision = followRevision;

    if (!document) {
      prev.pendingInstant = pendingInstant;
      return;
    }
    if (props.displayMode === "continuous" && props.pageNumber === undefined && followPaused) {
      prev.pendingInstant = false;
      return;
    }
    const hotspot = documentRef.current?.querySelector?.(activeMeasureSelector(props.currentMeasureId))
      ?? window.document?.querySelector?.(activeMeasureSelector(props.currentMeasureId));
    if (!hotspot) {
      prev.pendingInstant = pendingInstant;
      return;
    }
    const behavior: "smooth" | "instant" = pendingInstant ? "instant" : "smooth";
    prev.pendingInstant = false;
    if (props.displayMode === "continuous" && props.pageNumber === undefined) {
      const viewport = (
        typeof hotspot.closest === "function" ? hotspot.closest<HTMLElement>(".score-viewport") : null
      ) ?? (documentRef.current?.closest?.(".score-viewport") as HTMLElement | null);
      if (viewport) {
        programmaticScrollUntilRef.current = nowMs() + 900;
        scrollContinuousMeasureIntoView(hotspot, viewport, props.measures, props.currentMeasureId, props.zoom, behavior);
        return;
      }
    }
    scrollMeasureIntoView(hotspot, props.zoom, behavior);
  }, [document, followPaused, followRevision, props.currentMeasureId, props.displayMode, props.measures, props.pageNumber, props.zoom]);

  const onInitialPageReady = props.onInitialPageReady;
  const initialReadyUrlRef = useRef<string | null>(null);
  useEffect(() => {
    if (!onInitialPageReady) return;
    if (!document && !error) return;
    if (initialReadyUrlRef.current === props.pdfUrl) return;
    initialReadyUrlRef.current = props.pdfUrl;
    onInitialPageReady();
  }, [document, error, onInitialPageReady, props.pdfUrl]);

  if (error) return (
    <div className="score-error" role="alert">
      <p>{error}</p>
      <button
        type="button"
        className="quiet-button"
        onClick={() => {
          setError("");
          setDocument(null);
          setRetry((current) => current + 1);
        }}
      >重新載入樂譜</button>
    </div>
  );
  if (!document) return <div className="score-loading"><span />正在準備原譜…</div>;

  const pages = props.pageNumber !== undefined
    ? [Math.max(0, Math.min(document.numPages - 1, props.pageNumber - 1))]
    : props.displayMode === "page"
      ? [activePageIndex]
      : Array.from({ length: document.numPages }, (_, pageIndex) => pageIndex);

  const showPageControls = props.pageNumber === undefined && props.displayMode === "page" && document.numPages > 1;
  const showSideButtons = showPageControls && props.showSideButtons !== false;

  return (
    <div
      className={`pdf-document mode-${props.displayMode}`}
      ref={documentRef}
      {...swipeHandlers}
    >
      {showPageControls && (
        <PageTurnBar
          activePageIndex={activePageIndex}
          measurePageIndex={measurePageIndex}
          host={props.pagerHost}
          inlinePageButtons={props.inlinePageButtons}
          totalPages={document.numPages}
          isPlaying={props.isPlaying}
          onSelectPage={selectPage}
          onReturnToPlaying={returnToPlaying}
        />
      )}
      {showSideButtons && (
        <SidePageButtons
          host={props.overlayHost}
          activePageIndex={activePageIndex}
          totalPages={document.numPages}
          isPlaying={props.isPlaying}
          onSelectPage={selectPage}
        />
      )}
      {props.pageNumber === undefined && props.displayMode === "continuous" && followPaused && (
        <FollowReturnButton
          host={props.pagerHost}
          measureNumber={props.currentMeasureNumber}
          onReturn={returnToPlaying}
        />
      )}
      {pages.map((pageIndex) => (
        <div className="pdf-page-slot" key={pageIndex}>
          <PdfPage
            document={document}
            pageIndex={pageIndex}
            measures={props.measures.filter((measure) => measure.pageIndex === pageIndex)}
            currentMeasureId={props.currentMeasureId}
            playheadLine={props.playheadLine}
            loopMarks={props.loopMarks}
            zoomed={props.zoom !== undefined && props.zoom !== 100}
            onMeasureClick={props.onMeasureClick}
            devBoxes={props.devBoxes}
          />
        </div>
      ))}
    </div>
  );
}
