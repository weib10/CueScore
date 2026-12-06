import type { RefObject } from "react";

type ScoreView = "real" | "recognized";
type DisplayMode = "page" | "continuous";

type ScoreToolbarProps = {
  subtitle: string;
  scoreView: ScoreView;
  hasRecognizedScore: boolean;
  totalPdfUrl?: string;
  knownPageCount: number;
  displayMode: DisplayMode;
  metronomeButtonRef: RefObject<HTMLButtonElement | null>;
  metronomeOpen: boolean;
  metronomeId: string;
  onToggleMetronome: () => void;
  onShowTotalScore: () => void;
  onScoreViewChange: (view: ScoreView) => void;
  onDisplayModeChange: (mode: DisplayMode) => void;
};

/** The bar above the score: which score is showing, the metronome, total score, score source (developer mode only) and page mode. Holds no state. */
export function ScoreToolbar({
  subtitle,
  scoreView,
  hasRecognizedScore,
  totalPdfUrl,
  knownPageCount,
  displayMode,
  metronomeButtonRef,
  metronomeOpen,
  metronomeId,
  onToggleMetronome,
  onShowTotalScore,
  onScoreViewChange,
  onDisplayModeChange,
}: ScoreToolbarProps) {
  return (
    <div className="score-toolbar">
      <div>
        <span className="eyebrow">{scoreView === "recognized" && hasRecognizedScore ? "辨識樂譜草稿" : "原始分部譜"}</span>
        <strong>{scoreView === "recognized" && hasRecognizedScore ? "Clarinet 3 in B♭ · 辨識五線譜" : subtitle}</strong>
      </div>
      <div className="score-toolbar-controls">
        <button type="button" className="quiet-button metronome-trigger" ref={metronomeButtonRef}
          aria-expanded={metronomeOpen} aria-controls={metronomeOpen ? metronomeId : undefined}
          onClick={onToggleMetronome}>獨立節拍器</button>
        {totalPdfUrl && <button type="button" className="quiet-button" onClick={onShowTotalScore}>查看總譜 PDF</button>}
        {hasRecognizedScore && (
          <div className="segmented" role="group" aria-label="樂譜來源切換">
            <button
              type="button"
              className={scoreView === "real" ? "active" : ""}
              aria-pressed={scoreView === "real"}
              onClick={() => onScoreViewChange("real")}
            >真實樂譜</button>
            <button
              type="button"
              className={scoreView === "recognized" ? "active" : ""}
              aria-pressed={scoreView === "recognized"}
              onClick={() => onScoreViewChange("recognized")}
            >辨識樂譜</button>
          </div>
        )}
        {(scoreView === "real" || !hasRecognizedScore) && knownPageCount !== 1 && (
          <div className="segmented" role="group" aria-label="樂譜顯示模式">
            <button type="button" className={displayMode === "page" ? "active" : ""} aria-pressed={displayMode === "page"} onClick={() => onDisplayModeChange("page")}>整頁</button>
            <button type="button" className={displayMode === "continuous" ? "active" : ""} aria-pressed={displayMode === "continuous"} onClick={() => onDisplayModeChange("continuous")}>連續</button>
          </div>
        )}
      </div>
    </div>
  );
}
