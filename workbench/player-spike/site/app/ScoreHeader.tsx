import type { ReactNode, RefObject } from "react";
import type { DisplayMode } from "./scoreFit";

type ScoreHeaderProps = {
  pagerRef?: (host: HTMLDivElement | null) => void;
  title: string;
  onBack?: () => void;
  scoreView: "real" | "recognized";
  hasRecognizedScore: boolean;
  displayMode: DisplayMode;
  zoom: number;
  menuOpen: boolean;
  menuId: string;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleMenu: () => void;
  /** The open 譜面 menu (ScoreViewMenu), drawn under its button. */
  children?: ReactNode;
};

/**
 * What the 譜面 button says is on screen now: "符合寬度 · 125%"; in developer mode, where there is a second score
 * to pick, "原始 PDF · 符合寬度 · 125%" or "辨識譜".
 */
export function scoreViewSummary(scoreView: "real" | "recognized", hasRecognizedScore: boolean, displayMode: DisplayMode, zoom: number): string {
  if (scoreView === "recognized" && hasRecognizedScore) return "辨識譜";
  return [...(hasRecognizedScore ? ["原始 PDF"] : []), displayMode === "continuous" ? "符合寬度" : "整頁", ...(zoom !== 100 ? [`${zoom}%`] : [])].join(" · ");
}

/**
 * The line along the top of the score on the iPad and phone: the 譜面 button that opens the score menu (which
 * score in developer mode, whole page or fit width, size), and on the phone also 「‹ 曲庫」 and the song title, which the bottom bar
 * has no room for. The desktop hides it (its score toolbar has the same switches). Holds no state.
 */
export function ScoreHeader({
  pagerRef,
  title,
  onBack,
  scoreView,
  hasRecognizedScore,
  displayMode,
  zoom,
  menuOpen,
  menuId,
  menuButtonRef,
  onToggleMenu,
  children,
}: ScoreHeaderProps) {
  return (
    <div className="score-header">
      {onBack && <button className="back-button score-header-back" type="button" onClick={onBack} aria-label="返回曲庫">‹ 曲庫</button>}
      <h1 className="score-header-title">{title}</h1>
      {pagerRef && <div className="pager-host" ref={pagerRef} />}
      <div className="score-menu">
        <button
          type="button"
          className="score-menu-button"
          ref={menuButtonRef}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          onClick={onToggleMenu}
        >
          <b>譜面</b>
          <span className="score-menu-summary">{scoreViewSummary(scoreView, hasRecognizedScore, displayMode, zoom)}</span>
          <span className="score-menu-caret" aria-hidden="true">{menuOpen ? "▴" : "▾"}</span>
        </button>
        {children}
      </div>
    </div>
  );
}
