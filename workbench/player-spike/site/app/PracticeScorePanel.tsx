import { PRACTICE_STATUS_OPTIONS, practiceStatusLabel, type PracticeStatus } from "./practiceStatus";
import { ZOOM_LEVELS, type ScoreZoom } from "./scoreZoom";
import { ThemeSwitch } from "./ThemeSwitch";

type ScoreView = "real" | "recognized";
type DisplayMode = "page" | "continuous";

type PracticeScorePanelProps = {
  activePracticeStatus: PracticeStatus;
  savingPracticeStatus: boolean;
  /** Given only when this device may change the status; otherwise a read-only badge shows it. */
  onChangePracticeStatus?: (status: PracticeStatus) => void;
  practiceStatusError: string;
  subtitle: string;
  scoreView: ScoreView;
  hasRecognizedScore: boolean;
  totalPdfUrl?: string;
  knownPageCount: number;
  displayMode: DisplayMode;
  zoom: ScoreZoom;
  /** Given only on the iPad and phone; without it the 樂譜大小 control is not drawn at all. */
  onZoomChange?: (zoom: ScoreZoom) => void;
  onShowTotalScore: () => void;
  onScoreViewChange: (view: ScoreView) => void;
  onDisplayModeChange: (mode: DisplayMode) => void;
};

/**
 * The drawer's 練習與譜面 tab on the iPad and phone: practice status, score source, page
 * mode, the total score and the theme. On the desktop the same controls sit in the top bar
 * and the score toolbar, and this panel is hidden. Holds no state.
 */
export function PracticeScorePanel({
  activePracticeStatus,
  savingPracticeStatus,
  onChangePracticeStatus,
  practiceStatusError,
  subtitle,
  scoreView,
  hasRecognizedScore,
  totalPdfUrl,
  knownPageCount,
  displayMode,
  zoom,
  onZoomChange,
  onShowTotalScore,
  onScoreViewChange,
  onDisplayModeChange,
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
          <span>樂譜來源</span>
          <small>{recognized ? "辨識樂譜草稿" : "原始分部譜"}</small>
        </div>
        <p className="drawer-score-title">{recognized ? "Clarinet 3 in B♭ · 辨識五線譜" : subtitle}</p>
        {hasRecognizedScore && (
          <div className="segmented drawer-segmented" role="group" aria-label="樂譜來源切換">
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
        {totalPdfUrl && <button type="button" className="quiet-button drawer-wide-button" onClick={onShowTotalScore}>查看總譜 PDF</button>}
      </section>
      {(scoreView === "real" || !hasRecognizedScore) && knownPageCount !== 1 && (
        <section className="control-card">
          <div className="section-heading"><span>樂譜顯示</span></div>
          <div className="segmented drawer-segmented" role="group" aria-label="樂譜顯示模式">
            <button type="button" className={displayMode === "page" ? "active" : ""} aria-pressed={displayMode === "page"} onClick={() => onDisplayModeChange("page")}>整頁</button>
            <button type="button" className={displayMode === "continuous" ? "active" : ""} aria-pressed={displayMode === "continuous"} onClick={() => onDisplayModeChange("continuous")}>連續</button>
          </div>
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
        </section>
      )}
      <section className="control-card">
        <div className="section-heading"><span>外觀</span></div>
        <ThemeSwitch />
      </section>
    </>
  );
}
