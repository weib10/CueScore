import { formatSeconds } from "./formatTime";
import { usePlayheadBeat, type PlayheadBeat } from "./playheadBeat";
import type { MeasureOccurrence } from "./testSong";

type LocalTransportCardProps = {
  idPrefix: string;
  /** The part being practised, shown under the measure number on the first pass. */
  partLabel: string;
  currentOccurrence: MeasureOccurrence;
  playhead: PlayheadBeat;
  totalBeats: number;
  /** Clock time of a beat at the chosen speed. */
  secondsAt: (beat: number) => number;
  localPlaying: boolean;
  audioReady: boolean;
  audioLoading: boolean;
  pendingPlay: boolean;
  onSeek: (beat: number) => void;
  onPreviousMeasure: () => void;
  onNextMeasure: () => void;
  onTogglePlay: () => Promise<void>;
};

/** The time at the playhead: its text changes once a second, and only then is it drawn again. */
export function ElapsedTime({ playhead, secondsAt }: Pick<LocalTransportCardProps, "playhead" | "secondsAt">) {
  return <strong>{usePlayheadBeat(playhead, (beat) => formatSeconds(secondsAt(beat)))}</strong>;
}

/** The position slider, which follows the playhead on every frame. */
export function PositionSlider({ idPrefix, playhead, totalBeats, onSeek }: Pick<LocalTransportCardProps, "idPrefix" | "playhead" | "totalBeats" | "onSeek">) {
  const beat = usePlayheadBeat(playhead, (value) => value);
  return <input id={`${idPrefix}-score-timeline`} name="scoreBeat" className="timeline-slider" type="range" min="0" max={totalBeats} step=".02" value={beat} onChange={(event) => onSeek(Number(event.target.value))} aria-label="樂譜播放位置" />;
}

/** Score playback: current measure, time, position slider and the transport buttons. Holds no state. */
export function LocalTransportCard({
  idPrefix,
  partLabel,
  currentOccurrence,
  playhead,
  totalBeats,
  secondsAt,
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
        <ElapsedTime playhead={playhead} secondsAt={secondsAt} />
        <span>/ {formatSeconds(secondsAt(totalBeats))}</span>
      </div>
      <PositionSlider idPrefix={idPrefix} playhead={playhead} totalBeats={totalBeats} onSeek={onSeek} />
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
