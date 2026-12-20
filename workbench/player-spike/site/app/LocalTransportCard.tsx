import { formatSeconds } from "./formatTime";
import type { MeasureOccurrence } from "./testSong";

type LocalTransportCardProps = {
  idPrefix: string;
  /** The part being practised, shown under the measure number on the first pass. */
  partLabel: string;
  currentOccurrence: MeasureOccurrence;
  currentBeat: number;
  totalBeats: number;
  localTime: number;
  localTotalTime: number;
  localPlaying: boolean;
  audioReady: boolean;
  audioLoading: boolean;
  pendingPlay: boolean;
  onSeek: (beat: number) => void;
  onPreviousMeasure: () => void;
  onNextMeasure: () => void;
  onTogglePlay: () => Promise<void>;
};

/** Score playback: current measure, time, position slider and the transport buttons. Holds no state. */
export function LocalTransportCard({
  idPrefix,
  partLabel,
  currentOccurrence,
  currentBeat,
  totalBeats,
  localTime,
  localTotalTime,
  localPlaying,
  audioReady,
  audioLoading,
  pendingPlay,
  onSeek,
  onPreviousMeasure,
  onNextMeasure,
  onTogglePlay,
}: LocalTransportCardProps) {
  return (
    <section className="now-card local-transport-card">
      <div className="now-copy"><span>樂譜播放</span><strong>第 {currentOccurrence.printedNumber} 小節</strong><small>{currentOccurrence.pass > 1 ? `第 ${currentOccurrence.pass} 次` : partLabel}</small></div>
      <div className="time-readout">
        <strong>{formatSeconds(localTime)}</strong>
        <span>/ {formatSeconds(localTotalTime)}</span>
      </div>
      <input id={`${idPrefix}-score-timeline`} name="scoreBeat" className="timeline-slider" type="range" min="0" max={totalBeats} step=".02" value={currentBeat} onChange={(event) => onSeek(Number(event.target.value))} aria-label="樂譜播放位置" />
      <div className="transport">
        <button type="button" onClick={() => onSeek(0)} aria-label="回到開頭">⏮</button>
        <button type="button" onClick={onPreviousMeasure} aria-label="上一小節">−1</button>
        <button
          type="button"
          className={`play-button${audioLoading ? " is-loading" : ""}${pendingPlay ? " is-waiting" : ""}`}
          onClick={() => void onTogglePlay()}
          aria-busy={audioLoading}
          aria-label={audioLoading
            ? pendingPlay ? "已排隊，載入完成後開始播放" : "載入完成後開始播放"
            : localPlaying ? "暫停樂譜" : "播放樂譜"}
        >{audioLoading ? <span className="button-spinner" aria-hidden="true" /> : localPlaying ? "Ⅱ" : "▶"}</button>
        <button type="button" onClick={onNextMeasure} aria-label="下一小節">+1</button>
      </div>
      <div className={`audio-status${audioLoading ? " is-loading" : audioReady ? " is-ready" : ""}`} role="status"><span />{audioLoading
        ? pendingPlay ? "載入完成就會自動開始播放" : "正在載入樂器聲音，請稍候…"
        : audioReady ? "樂譜聲音已啟動" : "聲音已準備好，按 ▶ 開始"}</div>
    </section>
  );
}
