import type { ReactNode, RefObject } from "react";
import { measureLabel } from "./measureBoxes";

type PlayerBarControlsProps = {
  measureNumber: number;
  localPlaying: boolean;
  countInRemaining: number | null;
  audioLoading: boolean;
  pendingPlay: boolean;
  onTogglePlay: () => Promise<void>;
  onPreviousMeasure: () => void;
  onNextMeasure: () => void;
  /** The playhead is at the very start, or in the last measure: that way there is nowhere to go. */
  atStart: boolean;
  inLastMeasure: boolean;
  playbackBpm: number;
  onChangeBpm: (bpm: number) => void;
  tempoOpen: boolean;
  tempoId: string;
  tempoButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleTempo: () => void;
  /** The open tempo panel (TempoPopover), drawn beside the BPM. */
  tempoPopover?: ReactNode;
  /** Printed measure number of point A, or null when A is not set. */
  loopStartMeasure: number | null;
  /** Printed measure number of point B, or null when B is not set. */
  loopEndMeasure: number | null;
  onSetA: () => void;
  onSetB: () => void;
  onClearLoop: () => void;
  drawerOpen: boolean;
  drawerId: string;
  drawerButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleDrawer: () => void;
};

/** "12–16" (or "12" for a one-bar loop): the bars a complete A–B loop repeats; the bar shows it as 「第 12–16 小節」. */
export function loopRangeNumbers(start: number, end: number): string {
  return start === end ? String(start) : `${start}–${end}`;
}

/**
 * The always-visible controls of the iPad and phone bar: play, the current measure between its step arrows,
 * the BPM (its value opens the tempo panel), the 循環 group (A, B, clear and the range) and the button that
 * opens the control drawer. The desktop layout hides them (its side panel has the same controls), so they
 * live in the top bar in every layout and nothing remounts when the layout changes. Holds no state.
 */
export function PlayerBarControls({
  measureNumber,
  localPlaying,
  countInRemaining,
  audioLoading,
  pendingPlay,
  onTogglePlay,
  onPreviousMeasure,
  onNextMeasure,
  atStart,
  inLastMeasure,
  playbackBpm,
  onChangeBpm,
  tempoOpen,
  tempoId,
  tempoButtonRef,
  onToggleTempo,
  tempoPopover,
  loopStartMeasure,
  loopEndMeasure,
  onSetA,
  onSetB,
  onClearLoop,
  drawerOpen,
  drawerId,
  drawerButtonRef,
  onToggleDrawer,
}: PlayerBarControlsProps) {
  const loopSet = loopStartMeasure !== null && loopEndMeasure !== null;
  return (
    <div className="bar-controls">
      <div className="bar-transport">
        <button
          type="button"
          className={`play-button${audioLoading ? " is-loading" : ""}${pendingPlay ? " is-waiting" : ""}`}
          onClick={() => void onTogglePlay()}
          aria-busy={audioLoading}
          aria-label={countInRemaining !== null ? "取消預備拍" : audioLoading
            ? pendingPlay ? "已排隊，載入完成後開始播放" : "載入完成後開始播放"
            : localPlaying ? "暫停樂譜" : "播放樂譜"}
        >{countInRemaining !== null ? countInRemaining || "■"
          : audioLoading ? <span className="button-spinner" aria-hidden="true" /> : localPlaying ? "Ⅱ" : "▶"}</button>
        <div className="bar-step" role="group" aria-label="移動小節">
          <button type="button" disabled={atStart} onClick={onPreviousMeasure} aria-label="上一小節"><span aria-hidden="true">‹</span></button>
          {/* The slot is as wide as the worst case (a three-digit bar), so 9 → 10 moves nothing in the bar. */}
          <span className="bar-measure-slot">
            <span className="bar-measure-sizer" aria-hidden="true"><span className="bar-word">第 </span>888<span className="bar-word"> 小節</span></span>
            <span className="bar-measure">{measureNumber === 0
              ? <>弱起<span className="bar-word">小節</span></>
              : <><span className="bar-word">第 </span>{measureNumber}<span className="bar-word"> 小節</span></>}</span>
          </span>
          <button type="button" disabled={inLastMeasure} onClick={onNextMeasure} aria-label="下一小節"><span aria-hidden="true">›</span></button>
        </div>
      </div>
      <div className="bar-bpm" role="group" aria-label="樂譜速度">
        <button type="button" onClick={() => onChangeBpm(playbackBpm - 1)} aria-label="BPM 減一">−</button>
        <button
          type="button"
          className="bar-bpm-value"
          ref={tempoButtonRef}
          aria-label={`速度 ${playbackBpm} BPM`}
          aria-haspopup="dialog"
          aria-expanded={tempoOpen}
          aria-controls={tempoOpen ? tempoId : undefined}
          onClick={onToggleTempo}
        ><b>{playbackBpm}</b><small>BPM ▾</small></button>
        <button type="button" onClick={() => onChangeBpm(playbackBpm + 1)} aria-label="BPM 加一">+</button>
        {tempoPopover}
      </div>
      <div className={`bar-loop${loopSet ? " is-set" : ""}`} role="group" aria-label="樂譜 A–B 循環">
        <span className="bar-loop-label" aria-hidden="true">循環</span>
        <button
          type="button"
          className={loopStartMeasure !== null ? "marked" : ""}
          aria-pressed={loopStartMeasure !== null}
          aria-label={loopStartMeasure === null ? "A 設為起點" : `A 起點${measureLabel(loopStartMeasure)}`}
          onClick={onSetA}
        >A{loopStartMeasure !== null && !loopSet && <small>{loopStartMeasure === 0 ? "弱起" : loopStartMeasure}</small>}</button>
        <button
          type="button"
          className={loopEndMeasure !== null ? "marked" : ""}
          aria-pressed={loopEndMeasure !== null}
          aria-label={loopEndMeasure === null ? "B 設為終點" : `B 終點${measureLabel(loopEndMeasure)}`}
          onClick={onSetB}
        >B{loopEndMeasure !== null && !loopSet && <small>{loopEndMeasure === 0 ? "弱起" : loopEndMeasure}</small>}</button>
        <button
          type="button"
          className="bar-loop-clear"
          aria-label="清除循環"
          disabled={loopStartMeasure === null && loopEndMeasure === null}
          onClick={onClearLoop}
        ><span aria-hidden="true">✕</span></button>
        {/* The range's room is always there, as wide as the worst case (「第 888–888 小節」), so the label
            appearing must not push the rest of the bar sideways. Until both ends are set it holds a quiet hint
            naming the button to press next; the hint never adds width of its own (see .bar-loop-hint). */}
        <span className="bar-loop-slot">
          {/* Each label's words sit in one inner span: the label is a flex box, and spaces at the edge of a flex
              item are dropped (「第1–3小節」 instead of 「第 1–3 小節」). */}
          <span className="bar-loop-range-sizer" aria-hidden="true"><span><span className="bar-word">第 </span>888–888<span className="bar-word"> 小節</span></span></span>
          {loopSet ? (
            <span className="bar-loop-range">
              <span>{loopStartMeasure === 0 && loopEndMeasure === 0
                ? <>弱起<span className="bar-word">小節</span></>
                : loopStartMeasure === 0
                  ? <>弱起–{loopEndMeasure}<span className="bar-word"> 小節</span></>
                  : <><span className="bar-word">第 </span>{loopRangeNumbers(loopStartMeasure, loopEndMeasure)}<span className="bar-word"> 小節</span></>}</span>
            </span>
          ) : (
            // A tap does what the hint says, like the button it names; the hint stays aria-hidden and out of the tab
            // order because the A and B buttons are the accessible controls (and a button here would need a place in
            // the hold-still check every time it turns into the range).
            <span className="bar-loop-hint" aria-hidden="true" onClick={loopStartMeasure === null ? onSetA : onSetB}>
              {loopStartMeasure === null
                ? <span>按 A<span className="bar-word"> 設起點</span></span>
                : <span>按 B<span className="bar-word"> 設終點</span></span>}
            </span>
          )}
        </span>
      </div>
      <i className="bar-break" aria-hidden="true" />
      <button
        type="button"
        className="bar-drawer-toggle"
        ref={drawerButtonRef}
        aria-expanded={drawerOpen}
        aria-controls={drawerId}
        onClick={onToggleDrawer}
      >控制<span aria-hidden="true">{drawerOpen ? " ▾" : " ▴"}</span></button>
    </div>
  );
}
