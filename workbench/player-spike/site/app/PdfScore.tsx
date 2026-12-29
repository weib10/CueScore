"use client";
/* Rasterized local scans are the intentional stable iPad path, so this renders plain <img> elements. */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { createRenderLedger, pdfRenderScale, scrollMeasureIntoView } from "./scoreZoom";
import type { DevBoxLayer } from "./measureBoxes";
import type { MeasureRect } from "./testSong";

type PageLoadStatus = "loading" | "loaded" | "error";

type PdfScoreProps = {
  pdfUrl: string;
  pageUrls?: string[];
  measures: MeasureRect[];
  currentMeasureId: string;
  /** The line that shows where playback is; it goes into the box of the current measure. */
  playheadLine?: ReactNode;
  displayMode: "page" | "continuous";
  onMeasureClick: (measureId: string) => void;
  pageNumber?: number;
  pagerHost?: HTMLDivElement | null;
  onPageCount?: (count: number) => void;
  /** Percent (75, 100, 125, 150). CSS sizes the page boxes; here it re-centres the current bar and sizes PDF canvases for the zoomed box. */
  zoom?: number;
  /** Developer mode: measure outlines to draw over each page, under the tap targets and the playing highlight. */
  devBoxes?: DevBoxLayer[];
};

const measureIds = (measure: MeasureRect): string[] => measure.printedMeasureIds ?? [measure.printedMeasureId];
const isActiveMeasure = (measure: MeasureRect, currentMeasureId: string): boolean => (
  measureIds(measure).includes(currentMeasureId)
);
const activeMeasureSelector = (currentMeasureId: string): string => `[data-measure-ids~="${currentMeasureId}"]`;
/**
 * CSS cannot read an image's shape, so the page box is told its own (--page-aspect). A zoomed page
 * is sized from it and the slot's size, not from how many pixels the picture happens to have.
 */
const noteAspect = (box: HTMLElement | null | undefined, width: number, height: number): void => {
  if (width > 0 && height > 0) box?.style?.setProperty("--page-aspect", String(width / height));
};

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

function PageTurnBar({
  host,
  activePageIndex,
  totalPages,
  onSelectPage,
}: {
  host?: HTMLDivElement | null;
  activePageIndex: number;
  totalPages: number;
  onSelectPage: (pageIndex: number) => void;
}) {
  const bar = (
    <div className="page-turn-bar" role="navigation" aria-label="分頁切換">
      <button
        type="button"
        className="quiet-button"
        disabled={activePageIndex <= 0}
        onClick={() => onSelectPage(Math.max(0, activePageIndex - 1))}
      >上一頁</button>
      <span className="page-turn-label">{`第 ${activePageIndex + 1} / ${totalPages} 頁`}</span>
      <button
        type="button"
        className="quiet-button"
        disabled={activePageIndex >= totalPages - 1}
        onClick={() => onSelectPage(Math.min(totalPages - 1, activePageIndex + 1))}
      >下一頁</button>
    </div>
  );
  // Keep manual turns and preloading owned by the score, even when the controls share the toolbar.
  return host ? createPortal(bar, host) : bar;
}

function RasterScore({ pageUrls, ...props }: PdfScoreProps & { pageUrls: string[] }) {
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
  const [pageOverride, setPageOverride] = useState<{ forMeasurePage: number; page: number } | null>(null);
  const [pageStatuses, setPageStatuses] = useState<Record<number, PageLoadStatus>>({});
  const [retryCounts, setRetryCounts] = useState<Record<number, number>>({});
  const [visitedPages, setVisitedPages] = useState<number[]>(() => (
    props.displayMode === "continuous" && props.pageNumber === undefined
      ? pageUrls.map((_, index) => index)
      : [initialPageIndex]
  ));

  const documentRef = useRef<HTMLDivElement | null>(null);
  const imgNodesRef = useRef<Record<string, HTMLImageElement | null>>({});
  const slotNodesRef = useRef<Record<string, HTMLDivElement | null>>({});

  if (prevPagesKey !== pagesKey) {
    setPrevPagesKey(pagesKey);
    setPageOverride(null);
    setPageStatuses({});
    setRetryCounts({});
    setVisitedPages(
      props.displayMode === "continuous" && props.pageNumber === undefined
        ? pageUrls.map((_, index) => index)
        : [initialPageIndex],
    );
  }

  if (prevDisplayMode !== props.displayMode) {
    setPrevDisplayMode(props.displayMode);
    if (props.displayMode === "continuous") {
      setPageOverride(null);
      setVisitedPages(pageUrls.map((_, index) => index));
    }
  }

  const effectiveOverride = prevPagesKey === pagesKey && props.displayMode === "page" ? pageOverride : null;
  const activePageIndex = effectiveOverride && effectiveOverride.forMeasurePage === measurePageIndex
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

  const effectiveVisitedPages = prevPagesKey === pagesKey
    ? (() => {
      const missing = [currentPageIndex, preloadPageIndex].filter((index): index is number => (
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

  const markPageStatus = useCallback((pageIndex: number, nextStatus: PageLoadStatus) => {
    setPageStatuses((prev) => (prev[pageIndex] === nextStatus ? prev : { ...prev, [pageIndex]: nextStatus }));
  }, []);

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

  useEffect(() => {
    if (currentPageStatus !== "loaded") return;
    const selector = activeMeasureSelector(props.currentMeasureId);
    const activeSlot = slotNodesRef.current[`${pagesKey}:${currentPageIndex}`];
    let hotspot: Element | null | undefined;
    if (activeSlot && !activeSlot.hidden && typeof activeSlot.querySelector === "function") {
      hotspot = activeSlot.querySelector(selector);
    }
    if (!hotspot && (props.displayMode === "continuous" && props.pageNumber === undefined || !activeSlot)) {
      const visibleSelector = `.pdf-page-slot:not(.is-hidden-page):not([hidden]) .pdf-page:not(.is-loading) ${selector}`;
      hotspot = documentRef.current?.querySelector?.(visibleSelector)
        ?? window.document?.querySelector?.(visibleSelector);
    }
    if (hotspot) scrollMeasureIntoView(hotspot, props.zoom);
  }, [currentPageIndex, currentPageStatus, pagesKey, props.currentMeasureId, props.displayMode, props.pageNumber, props.zoom, settledPages]);

  return (
    <div className={`pdf-document mode-${props.displayMode}`} ref={documentRef}>
      {props.pageNumber === undefined && props.displayMode === "page" && pageUrls.length > 1 && (
        <PageTurnBar
          activePageIndex={activePageIndex}
          host={props.pagerHost}
          totalPages={pageUrls.length}
          onSelectPage={(nextPage) => {
            setPageOverride({ forMeasurePage: measurePageIndex, page: nextPage });
            setVisitedPages((prev) => (prev.includes(nextPage) ? prev : [...prev, nextPage].sort((a, b) => a - b)));
          }}
        />
      )}
      {pages.map((pageIndex) => {
        const pageUrl = pageUrls[pageIndex];
        const status: PageLoadStatus = effectiveStatuses[pageIndex] ?? "loading";
        const pageRetryCount = effectiveRetryCounts[pageIndex] ?? 0;
        const isHidden = props.pageNumber === undefined && props.displayMode === "page" && pageIndex !== currentPageIndex;
        const isLoading = status === "loading";
        const isError = status === "error";

        return (
          <div
            className={`pdf-page-slot${isHidden ? " is-hidden-page" : ""}`}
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
              >
                <img
                  key={`${pageUrl}-${pageRetryCount}`}
                  ref={imgRefCallbacks[pageIndex]}
                  src={pageUrl}
                  alt={`樂譜第 ${pageIndex + 1} 頁`}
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
                    {props.measures.filter((measure) => measure.pageIndex === pageIndex).map((measure) => {
                      const active = isActiveMeasure(measure, props.currentMeasureId);
                      return (
                        <button
                          type="button"
                          className={`measure-hotspot${active ? " is-current" : ""}`}
                          data-measure-id={measure.printedMeasureId}
                          data-measure-ids={measureIds(measure).join(" ")}
                          key={measure.printedMeasureId}
                          style={{
                            left: `${measure.rect.x * 100}%`, top: `${measure.rect.y * 100}%`,
                            width: `${measure.rect.width * 100}%`, height: `${measure.rect.height * 100}%`,
                          }}
                          onClick={(event) => {
                            if (event?.detail > 0) event.currentTarget?.blur?.();
                            props.onMeasureClick(measure.printedMeasureId);
                          }}
                          aria-label={`跳到第 ${measure.printedNumber} 小節`}
                        >
                          {active && props.playheadLine}
                        </button>
                      );
                    })}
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
  zoomed,
  onMeasureClick,
  devBoxes,
}: {
  document: PDFDocumentProxy;
  pageIndex: number;
  measures: MeasureRect[];
  currentMeasureId: string;
  playheadLine?: ReactNode;
  /** Zoomed pages are sized by CSS from their own shape, so the canvas is rendered for the page box itself. */
  zoomed: boolean;
  onMeasureClick: (measureId: string) => void;
  devBoxes?: DevBoxLayer[];
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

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
      // Zoomed, the page box is observed too and its own size changes re-enter here: keep the render already made or under
      // way at this size. A size is remembered only once it has rendered, so a failed or cancelled one is tried again.
      const version = ledger.start(size, zoomed);
      if (version === null) return;
      renderTask?.cancel();
      renderTask = null;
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
        ledger.finish(version, size);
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
  }, [document, pageIndex, zoomed]);

  return (
    <div className="pdf-page" ref={shellRef} data-page={pageIndex + 1}>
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
              key={measure.printedMeasureId}
              style={{
                left: `${measure.rect.x * 100}%`, top: `${measure.rect.y * 100}%`,
                width: `${measure.rect.width * 100}%`, height: `${measure.rect.height * 100}%`,
              }}
              onClick={(event) => {
                if (event?.detail > 0) event.currentTarget?.blur?.();
                onMeasureClick(measure.printedMeasureId);
              }}
              aria-label={`跳到第 ${measure.printedNumber} 小節`}
            >
              {active && playheadLine}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function PdfScore(props: PdfScoreProps) {
  const rasterPages = props.pageUrls?.length
    ? props.pageUrls
    : /\.(png|jpe?g|webp)$/i.test(props.pdfUrl) ? [props.pdfUrl] : [];
  if (rasterPages.length) return <RasterScore {...props} pageUrls={rasterPages} key={rasterPages.join("|")} />;

  return <PdfDocumentScore {...props} key={props.pdfUrl} />;
}

function PdfDocumentScore(props: PdfScoreProps) {
  const { onPageCount } = props;
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState("");
  const [prevDisplayMode, setPrevDisplayMode] = useState(props.displayMode);
  const [pageOverride, setPageOverride] = useState<{ forMeasurePage: number; page: number } | null>(null);

  if (prevDisplayMode !== props.displayMode) {
    setPrevDisplayMode(props.displayMode);
    if (props.displayMode === "continuous") setPageOverride(null);
  }

  useEffect(() => {
    let cancelled = false;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        loadingTask = pdfjs.getDocument({ url: props.pdfUrl });
        const loaded = await loadingTask.promise;
        if (!cancelled) setDocument(loaded);
      } catch (reason) {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "無法開啟樂譜");
      }
    })();
    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [props.pdfUrl]);

  useEffect(() => {
    if (document) onPageCount?.(document.numPages);
  }, [document, onPageCount]);

  useEffect(() => {
    if (!document) return;
    const hotspot = window.document?.querySelector?.(activeMeasureSelector(props.currentMeasureId));
    if (hotspot) scrollMeasureIntoView(hotspot, props.zoom);
  }, [document, props.currentMeasureId, props.displayMode, props.zoom]);

  if (error) return <div className="score-error" role="alert">樂譜載入失敗：{error}</div>;
  if (!document) return <div className="score-loading"><span />正在準備原譜…</div>;

  const activeMeasure = props.measures.find((measure) => isActiveMeasure(measure, props.currentMeasureId));
  const measurePageIndex = activeMeasure
    ? Math.max(0, Math.min(document.numPages - 1, activeMeasure.pageIndex))
    : 0;
  const activePageIndex = pageOverride && pageOverride.forMeasurePage === measurePageIndex
    ? Math.max(0, Math.min(document.numPages - 1, pageOverride.page))
    : measurePageIndex;
  const pages = props.pageNumber !== undefined
    ? [Math.max(0, Math.min(document.numPages - 1, props.pageNumber - 1))]
    : props.displayMode === "page"
      ? [activePageIndex]
      : Array.from({ length: document.numPages }, (_, pageIndex) => pageIndex);

  return (
    <div className={`pdf-document mode-${props.displayMode}`}>
      {props.pageNumber === undefined && props.displayMode === "page" && document.numPages > 1 && (
        <PageTurnBar
          activePageIndex={activePageIndex}
          host={props.pagerHost}
          totalPages={document.numPages}
          onSelectPage={(nextPage) => setPageOverride({ forMeasurePage: measurePageIndex, page: nextPage })}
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
            zoomed={props.zoom !== undefined && props.zoom !== 100}
            onMeasureClick={props.onMeasureClick}
            devBoxes={props.devBoxes}
          />
        </div>
      ))}
    </div>
  );
}
