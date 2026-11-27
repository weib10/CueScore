"use client";
/* eslint-disable @next/next/no-img-element -- rasterized local scans are the intentional stable iPad path */

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { MeasureRect } from "./testSong";

type PdfScoreProps = {
  pdfUrl: string;
  pageUrls?: string[];
  measures: MeasureRect[];
  currentMeasureId: string;
  progress: number;
  displayMode: "page" | "continuous";
  onMeasureClick: (measureId: string) => void;
  pageNumber?: number;
  onPageCount?: (count: number) => void;
};

const measureIds = (measure: MeasureRect): string[] => measure.printedMeasureIds ?? [measure.printedMeasureId];
const isActiveMeasure = (measure: MeasureRect, currentMeasureId: string): boolean => (
  measureIds(measure).includes(currentMeasureId)
);
const activeMeasureSelector = (currentMeasureId: string): string => `[data-measure-ids~="${currentMeasureId}"]`;

function PageTurnBar({
  activePageIndex,
  totalPages,
  onSelectPage,
}: {
  activePageIndex: number;
  totalPages: number;
  onSelectPage: (pageIndex: number) => void;
}) {
  return (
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
}

function RasterScore({ pageUrls, ...props }: PdfScoreProps & { pageUrls: string[] }) {
  const [firstPageShown, setFirstPageShown] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [prevDisplayMode, setPrevDisplayMode] = useState(props.displayMode);
  const [pageOverride, setPageOverride] = useState<{ forMeasurePage: number; page: number } | null>(null);

  if (prevDisplayMode !== props.displayMode) {
    setPrevDisplayMode(props.displayMode);
    if (props.displayMode === "continuous") setPageOverride(null);
  }

  useEffect(() => {
    if (!firstPageShown || loadError) return;
    const hotspot = window.document?.querySelector?.(activeMeasureSelector(props.currentMeasureId));
    hotspot?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [firstPageShown, loadError, props.currentMeasureId, props.displayMode]);

  if (loadError) {
    return (
      <div className="score-error" role="alert">
        <p>樂譜圖片載入失敗，請確認網路連線後重試。</p>
        <button
          type="button"
          className="quiet-button"
          onClick={() => {
            setLoadError(false);
            setFirstPageShown(false);
            setRetryCount((count) => count + 1);
          }}
        >重新載入樂譜</button>
      </div>
    );
  }

  // A scanned page is a large image over the house Wi-Fi.  Say so instead of
  // leaving a blank panel that invites another tap.
  if (!firstPageShown) {
    return (
      <>
        <div className="score-loading" role="status"><span />正在載入樂譜…</div>
        <img
          key={`${pageUrls[0]}-${retryCount}`}
          className="score-preloader"
          src={pageUrls[0]}
          alt=""
          aria-hidden="true"
          onLoad={() => setFirstPageShown(true)}
          onError={() => setLoadError(true)}
        />
      </>
    );
  }

  const activeMeasure = props.measures.find((measure) => isActiveMeasure(measure, props.currentMeasureId));
  const measurePageIndex = activeMeasure
    ? Math.max(0, Math.min(pageUrls.length - 1, activeMeasure.pageIndex))
    : 0;
  const activePageIndex = pageOverride && pageOverride.forMeasurePage === measurePageIndex
    ? Math.max(0, Math.min(pageUrls.length - 1, pageOverride.page))
    : measurePageIndex;
  const pages = props.pageNumber !== undefined
    ? [Math.max(0, Math.min(pageUrls.length - 1, props.pageNumber - 1))]
    : props.displayMode === "page"
      ? [activePageIndex]
      : pageUrls.map((_, pageIndex) => pageIndex);

  return (
    <div className={`pdf-document mode-${props.displayMode}`}>
      {props.pageNumber === undefined && props.displayMode === "page" && pageUrls.length > 1 && (
        <PageTurnBar
          activePageIndex={activePageIndex}
          totalPages={pageUrls.length}
          onSelectPage={(nextPage) => setPageOverride({ forMeasurePage: measurePageIndex, page: nextPage })}
        />
      )}
      {pages.map((pageIndex) => {
        const pageUrl = pageUrls[pageIndex];
        return (
          <div className="pdf-page-slot" key={pageUrl}>
            <div className="pdf-page image-score-page" data-page={pageIndex + 1}>
              <img
                key={`${pageUrl}-${retryCount}`}
                src={pageUrl}
                alt={`樂譜第 ${pageIndex + 1} 頁`}
                onError={() => setLoadError(true)}
              />
              <div className="measure-layer">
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
                      {active && <span className="playhead-line" style={{ left: `${Math.max(0, Math.min(1, props.progress)) * 100}%` }} />}
                    </button>
                  );
                })}
              </div>
            </div>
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
  progress,
  onMeasureClick,
}: {
  document: PDFDocumentProxy;
  pageIndex: number;
  measures: MeasureRect[];
  currentMeasureId: string;
  progress: number;
  onMeasureClick: (measureId: string) => void;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const shell = shellRef.current;
    const canvas = canvasRef.current;
    if (!shell || !canvas) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;
    let renderVersion = 0;

    const render = async () => {
      const version = ++renderVersion;
      renderTask?.cancel();
      renderTask = null;
      const page = await document.getPage(pageIndex + 1);
      const baseViewport = page.getViewport({ scale: 1 });
      const cssWidth = Math.max(300, shell.parentElement?.clientWidth || shell.clientWidth);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: cssWidth * dpr / baseViewport.width });
      if (cancelled || version !== renderVersion) return;
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      shell.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
      renderTask = page.render({ canvas, viewport });
      try {
        await renderTask.promise;
      } catch (reason) {
        if (!(reason instanceof Error) || reason.name !== "RenderingCancelledException") throw reason;
      }
    };

    const observer = new ResizeObserver(() => void render());
    observer.observe(shell.parentElement ?? shell);
    void render();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      observer.disconnect();
    };
  }, [document, pageIndex]);

  return (
    <div className="pdf-page" ref={shellRef} data-page={pageIndex + 1}>
      <canvas ref={canvasRef} aria-label={`樂譜第 ${pageIndex + 1} 頁`} />
      <div className="measure-layer">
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
              {active && <span className="playhead-line" style={{ left: `${Math.max(0, Math.min(1, progress)) * 100}%` }} />}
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
    hotspot?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [document, props.currentMeasureId, props.displayMode]);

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
            progress={props.progress}
            onMeasureClick={props.onMeasureClick}
          />
        </div>
      ))}
    </div>
  );
}
