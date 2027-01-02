import type { ReactNode } from "react";
import { PRACTICE_STATUS_OPTIONS, practiceStatusLabel, type PracticeStatus } from "./practiceStatus";
import type { DisplayMode } from "./scoreFit";
import { ZOOM_LEVELS, type ScoreZoom } from "./scoreZoom";
import { ThemeSwitch } from "./ThemeSwitch";

type ScoreView = "real" | "recognized";

type PracticeScorePanelProps = {
  activePracticeStatus: PracticeStatus;
  savingPracticeStatus: boolean;
  /** Given only when this device may change the status; otherwise a read-only badge shows it. */
  onChangePracticeStatus?: (status: PracticeStatus) => void;
  practiceStatusError: string;
  subtitle: string;
  /** The title while the recognized score shows. */
  recognizedSubtitle: string;
  scoreView: ScoreView;
  hasRecognizedScore: boolean;
  totalPdfUrl?: string;
  displayMode: DisplayMode;
  zoom: ScoreZoom;
  /** Given only on the iPad and phone; without it the 樂譜大小 control is not drawn at all. */
  onZoomChange?: (zoom: ScoreZoom) => void;
  onShowTotalScore: () => void;
  onScoreViewChange: (view: ScoreView) => void;
  onDisplayModeChange: (mode: DisplayMode) => void;
  colorSwitch?: ReactNode;
  /** The half-page look-ahead switch; given only in whole-page mode on a score of several pages. */
  halfTurnSwitch?: ReactNode;
  /** Why that switch rests while the score is enlarged, and what brings it back; null otherwise. It sits under the sizes, so choosing one moves none of them. */
  halfTurnNote?: string | null;
  /** The switch for opening songs at the measure practised last. */
  openAtLastSwitch?: ReactNode;
  /** Developer mode only: whether the measure boxes are drawn, and the switch for them. Without the handler there is no switch. */
  measureBoxes?: boolean;
  onMeasureBoxesChange?: (on: boolean) => void;
};

/**
 * The drawer's 練習與譜面 tab on the iPad and phone: practice status, score source and measure boxes (developer mode only), whole page
 * or fit width, size, the total score and the theme. The score's 譜面 menu (ScoreViewMenu) sets
 * the same state with the same words. On the desktop the same controls sit in the top bar
 * and the score toolbar, and this panel is hidden. Holds no state.
 */
export function PracticeScorePanel({
  activePracticeStatus,
  savingPracticeStatus,
  onChangePracticeStatus,
  practiceStatusError,
  subtitle,
  recognizedSubtitle,
  scoreView,
  hasRecognizedScore,
  totalPdfUrl,
  displayMode,
  zoom,
  onZoomChange,
  onShowTotalScore,
  onScoreViewChange,
  onDisplayModeChange,
  colorSwitch,
  halfTurnSwitch,
  halfTurnNote,
  openAtLastSwitch,
  measureBoxes = false,
  onMeasureBoxesChange,
}: PracticeScorePanelProps) {
  const recognized = scoreView === "recognized" && hasRecognizedScore;
  return (
    <>
      {practiceStatusError && <div className="player-message error drawer-message" role="alert">{practiceStatusError}</div>}
      <section className="control-card">
        <div className="section-heading"><span>練習狀態</span></div>
        {onChangePracticeStatus ? (
          <div className="segmented practice-status-switch drawer-segmented" role="group" aria-label="練習狀態">
            {PRACTICE_STATUS_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                className={activePracticeStatus === option.value ? `active is-${option.value}` : ""}
                aria-pressed={activePracticeStatus === option.value}
                disabled={savingPracticeStatus}
                onClick={() => onChangePracticeStatus(option.value)}
              >{option.label}</button>
            ))}
          </div>
        ) : (
          <div className={`practice-badge is-${activePracticeStatus}`}><span />{practiceStatusLabel(activePracticeStatus)}</div>
        )}
      </section>
      <section className="control-card">
        <div className="section-heading">
          <span>{hasRecognizedScore ? "樂譜來源" : "樂譜"}</span>
          {hasRecognizedScore && <small>{recognized ? "辨識樂譜草稿" : "原始分部譜"}</small>}
        </div>
        <p className="drawer-score-title">{recognized ? recognizedSubtitle : subtitle}</p>
        {hasRecognizedScore && (
          <div className="segmented drawer-segmented" role="group" aria-label="樂譜來源切換">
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
        {totalPdfUrl && <button type="button" className="quiet-button drawer-wide-button" onClick={onShowTotalScore}>查看總譜 PDF</button>}
      </section>
      {/* Fit width helps a one-page score too (a whole portrait page is small on a wide screen), so it is always offered. */}
      {(scoreView === "real" || !hasRecognizedScore) && (
        <section className="control-card">
          <div className="section-heading"><span>樂譜顯示</span></div>
          <div className="segmented drawer-segmented" role="group" aria-label="樂譜顯示模式">
            <button type="button" className={displayMode === "page" ? "active" : ""} aria-pressed={displayMode === "page"} onClick={() => onDisplayModeChange("page")}>整頁</button>
            <button type="button" className={displayMode === "continuous" ? "active" : ""} aria-pressed={displayMode === "continuous"} onClick={() => onDisplayModeChange("continuous")}>連續</button>
          </div>
          {halfTurnSwitch}
        </section>
      )}
      {onZoomChange && (scoreView === "real" || !hasRecognizedScore) && (
        <section className="control-card">
          <div className="section-heading"><span>樂譜大小</span></div>
          <div className="segmented drawer-segmented" role="group" aria-label="樂譜大小">
            {ZOOM_LEVELS.map((level) => (
              <button type="button" key={level} className={zoom === level ? "active" : ""} aria-pressed={zoom === level} onClick={() => onZoomChange(level)}>{level}%</button>
            ))}
          </div>
          {halfTurnNote && <p className="half-turn-note" role="status">{halfTurnNote}</p>}
        </section>
      )}
      {onMeasureBoxesChange && (scoreView === "real" || !hasRecognizedScore) && (
        <section className="control-card" data-dev-view="boxes-card">
          <div className="section-heading"><span>開發者檢視</span></div>
          <button type="button" className={`quiet-button drawer-wide-button dev-boxes-toggle${measureBoxes ? " active" : ""}`} data-dev-view="boxes-toggle"
            aria-pressed={measureBoxes} onClick={() => onMeasureBoxesChange(!measureBoxes)}>小節框</button>
        </section>
      )}
      {openAtLastSwitch && (
        <section className="control-card">
          <div className="section-heading"><span>練習位置</span></div>
          {openAtLastSwitch}
        </section>
      )}
      <section className="control-card">
        <div className="section-heading"><span>外觀</span></div>
        {colorSwitch}
        <ThemeSwitch />
      </section>
    </>
  );
}
