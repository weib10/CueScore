import type { ReactNode, RefObject } from "react";

type ScoreView = "real" | "recognized";
type DisplayMode = "page" | "continuous";

type ScoreToolbarProps = {
  pagerRef?: (host: HTMLDivElement | null) => void;
  subtitle: string;
  /** The title while the recognized score shows. */
  recognizedSubtitle: string;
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
  colorSwitch?: ReactNode;
  /** The half-page look-ahead switch; given only in whole-page mode on a score of several pages. */
  halfTurnSwitch?: ReactNode;
  /** Developer mode only: whether the measure boxes are drawn, and the switch for them. Without the handler there is no switch. */
  measureBoxes?: boolean;
  onMeasureBoxesChange?: (on: boolean) => void;
};

/** The bar above the score: which score is showing, the metronome, total score, score source and measure boxes (developer mode only) and page mode. Holds no state. */
export function ScoreToolbar({
  pagerRef,
  subtitle,
  recognizedSubtitle,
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
  colorSwitch,
  halfTurnSwitch,
  measureBoxes = false,
  onMeasureBoxesChange,
}: ScoreToolbarProps) {
  return (
    <div className="score-toolbar">
      <div>
        {onMeasureBoxesChange && <span className="eyebrow">{scoreView === "recognized" && hasRecognizedScore ? "辨識樂譜草稿" : "原始分部譜"}</span>}
        <strong>{scoreView === "recognized" && hasRecognizedScore ? recognizedSubtitle : subtitle}</strong>
      </div>
      {pagerRef && <div className="pager-host" ref={pagerRef} />}
      <div className="score-toolbar-controls">
        <button type="button" className="quiet-button metronome-trigger" ref={metronomeButtonRef}
          aria-expanded={metronomeOpen} aria-controls={metronomeOpen ? metronomeId : undefined}
          onClick={onToggleMetronome}>獨立節拍器</button>
        {totalPdfUrl && <button type="button" className="quiet-button" onClick={onShowTotalScore}>查看總譜 PDF</button>}
        {colorSwitch}
        {hasRecognizedScore && (
          <div className="segmented" role="group" aria-label="樂譜來源切換">
            <button
              type="button"
              className={scoreView === "real" ? "active" : ""}
              aria-pressed={scoreView === "real"}
              onClick={() => onScoreViewChange("real")}
            >原始 PDF</button>
            <button
              type="button"
              className={scoreView === "recognized" ? "active" : ""}
              aria-pressed={scoreView === "recognized"}
              onClick={() => onScoreViewChange("recognized")}
            >辨識譜</button>
          </div>
        )}
        {onMeasureBoxesChange && (scoreView === "real" || !hasRecognizedScore) && (
          <button type="button" className={`quiet-button dev-boxes-toggle${measureBoxes ? " active" : ""}`} data-dev-view="boxes-toggle"
            aria-pressed={measureBoxes} onClick={() => onMeasureBoxesChange(!measureBoxes)}>小節框</button>
        )}
        {halfTurnSwitch}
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
