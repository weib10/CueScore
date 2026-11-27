"use client";

import { useEffect, useId, useRef, useState } from "react";
import { PdfScore } from "./PdfScore";

export function TotalScoreReview({ title, pdfUrl, onClose }: {
  title: string;
  pdfUrl: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const idBase = useId();
  const headingId = `${idBase}-heading`;
  const pageSelectId = `${idBase}-page`;
  const zoomSelectId = `${idBase}-zoom`;
  const [page, setPage] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [zoom, setZoom] = useState(100);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  useEffect(() => {
    viewportRef.current?.scrollTo({ top: 0, left: 0 });
  }, [page]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as { tagName?: string } | null;
      const tag = target?.tagName?.toUpperCase();
      if (tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA") return;
      if (event.key === "ArrowLeft" && pageCount > 0 && page > 1) {
        event.preventDefault();
        setPage((current) => Math.max(1, current - 1));
      } else if (event.key === "ArrowRight" && pageCount > 0 && page < pageCount) {
        event.preventDefault();
        setPage((current) => Math.min(pageCount, current + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener?.("keydown", onKeyDown);
  }, [page, pageCount]);

  return (
    /* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- native <dialog> backdrop click; Escape is handled by onCancel */
    <dialog
      className="total-score-review"
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <header className="total-score-heading">
        <div><span className="eyebrow">原始總譜 PDF</span><h2 id={headingId}>{title}</h2></div>
        <button type="button" className="quiet-button" onClick={onClose}>關閉總譜</button>
      </header>
      <p className="total-score-note">供逐頁對照；總譜 PDF 不包含可播放的其他聲部音訊。</p>
      <nav className="total-score-controls" aria-label="總譜翻頁與縮放">
        <button type="button" className="quiet-button" disabled={page <= 1 || !pageCount} onClick={() => setPage(page - 1)}>上一頁</button>
        <label htmlFor={pageSelectId}>頁碼 <select id={pageSelectId} name="totalScorePage" aria-label="總譜頁碼" value={page} disabled={!pageCount} onChange={(event) => setPage(Number(event.target.value))}>
          {Array.from({ length: pageCount || 1 }, (_, index) => <option value={index + 1} key={index}>{index + 1}</option>)}
        </select> / {pageCount || "–"}</label>
        <button type="button" className="quiet-button" disabled={!pageCount || page >= pageCount} onClick={() => setPage(page + 1)}>下一頁</button>
        <label htmlFor={zoomSelectId}>放大 <select id={zoomSelectId} name="totalScoreZoom" aria-label="總譜放大比例" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}>
          {[100, 150, 200].map((value) => <option key={value} value={value}>{value}%</option>)}
        </select></label>
        <a href={pdfUrl} download>下載原始 PDF</a>
      </nav>
      <div className="total-score-viewport" ref={viewportRef}>
        <div style={{ width: `${zoom}%` }}>
          <PdfScore pdfUrl={pdfUrl} measures={[]} currentMeasureId="" progress={0} displayMode="page" onMeasureClick={() => {}} pageNumber={page} onPageCount={setPageCount} />
        </div>
      </div>
    </dialog>
  );
}
