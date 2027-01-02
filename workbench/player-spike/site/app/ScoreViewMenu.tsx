import type { ReactNode, Ref } from "react";
import type { DisplayMode } from "./scoreFit";
import { ZOOM_LEVELS, type ScoreZoom } from "./scoreZoom";

type ScoreViewMenuProps = {
  id: string;
  panelRef?: Ref<HTMLDivElement>;
  scoreView: "real" | "recognized";
  hasRecognizedScore: boolean;
  displayMode: DisplayMode;
  zoom: ScoreZoom;
  onScoreViewChange: (view: "real" | "recognized") => void;
  onDisplayModeChange: (mode: DisplayMode) => void;
  onZoomChange: (zoom: ScoreZoom) => void;
  /** Closes the menu: 完成 and Escape give the focus back to the 譜面 button, a tap beside the menu does not. */
  onClose: (refocus: boolean) => void;
  colorSwitch?: ReactNode;
  /** The half-page look-ahead switch; given only in whole-page mode on a score of several pages. */
  halfTurnSwitch?: ReactNode;
  /** Why that switch rests while the score is enlarged, and what brings it back; null otherwise. */
  halfTurnNote?: string | null;
  /** The switch for opening songs at the measure practised last. */
  openAtLastSwitch?: ReactNode;
  /** Developer mode only: whether the measure boxes are drawn, and the switch for them. Without the handler there is no switch. */
  measureBoxes?: boolean;
  onMeasureBoxesChange?: (on: boolean) => void;
};

/**
 * The 譜面 menu under the score's 譜面 button (iPad and phone): which score and the measure boxes (developer mode only), whole page or fit width, and the
 * size. It sets the same state as the drawer's 練習與譜面 tab. Drawn only while open; a tap anywhere beside it
 * closes it without reaching what is underneath. Holds no state.
 */
export function ScoreViewMenu({
  id,
  panelRef,
  scoreView,
  hasRecognizedScore,
  displayMode,
  zoom,
  onScoreViewChange,
  onDisplayModeChange,
  onZoomChange,
  onClose,
  colorSwitch,
  halfTurnSwitch,
  halfTurnNote,
  openAtLastSwitch,
  measureBoxes = false,
  onMeasureBoxesChange,
}: ScoreViewMenuProps) {
  const real = scoreView === "real" || !hasRecognizedScore;
  return (
    <>
      <div className="popover-scrim" role="presentation" onClick={() => onClose(false)} />
      <div className="popover-panel score-menu-panel" id={id} role="dialog" aria-label="譜面設定" ref={panelRef}>
        {hasRecognizedScore && (
          <div className="popover-row">
            <span className="popover-label">樂譜</span>
            <div className="segmented" role="group" aria-label="譜面來源">
              <button type="button" className={real ? "active" : ""} aria-pressed={real} onClick={() => onScoreViewChange("real")}>原始 PDF</button>
              <button type="button" className={real ? "" : "active"} aria-pressed={!real} onClick={() => onScoreViewChange("recognized")}>辨識譜</button>
            </div>
          </div>
        )}
        {real && (
          <>
            <div className="popover-row">
              <span className="popover-label">顯示</span>
              <div className="segmented" role="group" aria-label="譜面顯示">
                <button type="button" className={displayMode === "page" ? "active" : ""} aria-pressed={displayMode === "page"} onClick={() => onDisplayModeChange("page")}>整頁</button>
                <button type="button" className={displayMode === "continuous" ? "active" : ""} aria-pressed={displayMode === "continuous"} onClick={() => onDisplayModeChange("continuous")}>連續</button>
              </div>
            </div>
            <div className="popover-row">
              <span className="popover-label">大小</span>
              <div className="segmented" role="group" aria-label="譜面大小">
                {ZOOM_LEVELS.map((level) => (
                  <button type="button" key={level} className={zoom === level ? "active" : ""} aria-pressed={zoom === level} onClick={() => onZoomChange(level)}>{level}%</button>
                ))}
              </div>
              {/* Here, not by the switch: on a phone held sideways the switch is below the part of the menu that shows. */}
              {halfTurnNote && <p className="half-turn-note" role="status">{halfTurnNote}</p>}
            </div>
            {(colorSwitch || halfTurnSwitch || openAtLastSwitch) && (
              <div className="popover-row">
                <span className="popover-label">播放</span>
                {colorSwitch}
                {halfTurnSwitch}
                {openAtLastSwitch}
              </div>
            )}
            {onMeasureBoxesChange && (
              <div className="popover-row">
                <span className="popover-label">開發</span>
                <button type="button" className={`quiet-button dev-boxes-toggle${measureBoxes ? " active" : ""}`} data-dev-view="boxes-toggle"
                  aria-pressed={measureBoxes} onClick={() => onMeasureBoxesChange(!measureBoxes)}>小節框</button>
              </div>
            )}
          </>
        )}
        {!real && <p className="popover-note">辨識譜是草稿，只有一種顯示方式。</p>}
        <button type="button" className="quiet-button popover-done" onClick={() => onClose(true)}>完成</button>
      </div>
    </>
  );
}
