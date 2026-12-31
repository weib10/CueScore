import type { RefObject } from "react";

type ColumnRailProps = {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  collapseRef: RefObject<HTMLButtonElement | null>;
  expandRef: RefObject<HTMLButtonElement | null>;
  localPlaying: boolean;
  countInRemaining: number | null;
  audioLoading: boolean;
  pendingPlay: boolean;
  onTogglePlay: () => Promise<void>;
};

/**
 * The desktop right column's collapse control. Expanded, it is the row on top of the column (the
 * key hints and 收合右側欄); collapsed, it is the whole narrow rail (展開 and play/pause). The
 * rest of the column stays mounted behind it (see PracticePlayer). Holds no state.
 */
export function ColumnRail({
  collapsed,
  onToggleCollapsed,
  collapseRef,
  expandRef,
  localPlaying,
  countInRemaining,
  audioLoading,
  pendingPlay,
  onTogglePlay,
}: ColumnRailProps) {
  if (!collapsed) {
    return (
      <div className="panel-top">
        <span>快捷鍵：<kbd className="kbd">\</kbd> 收合{"　"}<kbd className="kbd">?</kbd> 說明</span>
        <button type="button" className="quiet-button" ref={collapseRef} onClick={onToggleCollapsed}>收合右側欄 <span aria-hidden="true">⟩</span></button>
      </div>
    );
  }
  return (
    <div className="column-rail">
      <button type="button" className="quiet-button" ref={expandRef} aria-label="展開右側欄" onClick={onToggleCollapsed}>‹</button>
      <button
        type="button"
        className={`quiet-button play-button${audioLoading ? " is-loading" : ""}${pendingPlay ? " is-waiting" : ""}`}
        onClick={() => void onTogglePlay()}
        aria-busy={audioLoading}
        aria-label={countInRemaining !== null ? "取消預備拍" : audioLoading
          ? pendingPlay ? "已排隊，載入完成後開始播放" : "載入完成後開始播放"
          : localPlaying ? "暫停樂譜" : "播放樂譜"}
      >{countInRemaining !== null ? countInRemaining || "■"
        : audioLoading ? <span className="button-spinner" aria-hidden="true" /> : localPlaying ? "Ⅱ" : "▶"}</button>
      <span className="column-rail-label" aria-hidden="true">控制欄</span>
    </div>
  );
}
