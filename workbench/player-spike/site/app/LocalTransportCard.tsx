import type { ReactNode } from "react";
import type { MeasureReport } from "./apiClient";
import { formatSeconds } from "./formatTime";
import { measuresText } from "./heardMeasures";
import { measureLabel } from "./measureBoxes";
import { usePlayheadBeat, type PlayheadBeat } from "./playheadBeat";
import type { MeasureOccurrence } from "./testSong";

/** The last press on 「這小節怪怪的」: what it reported, and whether the server has kept it. */
export type ReportPress = { report: MeasureReport; state: "sending" | "kept" | "lost" };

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
  countInRemaining: number | null;
  audioReady: boolean;
  audioLoading: boolean;
  pendingPlay: boolean;
  onSeek: (beat: number) => void;
  onPreviousMeasure: () => void;
  onNextMeasure: () => void;
  /** The playhead is at the very start, or in the last measure: that way there is nowhere to go. */
  atStart: boolean;
  inLastMeasure: boolean;
  onTogglePlay: () => Promise<void>;
  /** Left out where the device may not write to the library: then there is no button. */
  reportButton?: ReactNode;
  reportPress: ReportPress | null;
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

/** The card's one line of news, with its class. The report button itself says whether a press was kept; this line, of which measures. */
function statusLine({ reportPress, audioLoading, pendingPlay, audioReady, localPlaying, countInRemaining }: Pick<LocalTransportCardProps, "reportPress" | "audioLoading" | "pendingPlay" | "audioReady" | "localPlaying" | "countInRemaining">) {
  if (countInRemaining !== null) return ["is-ready", countInRemaining ? `預備拍 ${countInRemaining}` : "預備拍"];
  if (audioLoading) return ["is-loading", pendingPlay ? "載入完成就會自動開始播放" : "正在載入樂器聲音，請稍候…"];
  if (reportPress?.state === "kept") return ["is-ready", `記下了：${measuresText(reportPress.report.measures)}`];
  if (reportPress?.state === "lost") return ["is-lost", `沒記到${measuresText(reportPress.report.measures)}，請再按一次`];
  if (!audioReady) return ["", "聲音已準備好，按 ▶ 開始"];
  return localPlaying ? ["is-ready", "樂譜播放中"] : ["", "已暫停"];
}

export function ReportButton({ onReport, reportPress }: { onReport: () => void; reportPress: ReportPress | null }) {
  return (
    <button
      type="button"
      className={`quiet-button report-button${reportPress ? ` is-${reportPress.state}` : ""}`}
      onClick={(event) => {
        // After a click or a tap the space bar is for playing again, not for a second report.
        if (event.detail > 0) event.currentTarget.blur();
        onReport();
      }}
      aria-busy={reportPress?.state === "sending"}
    >{reportPress?.state === "kept" ? "✓ 記下了" : reportPress?.state === "lost" ? "沒記到，再按" : "這小節怪怪的"}</button>
  );
}

/** Score playback: current measure, time, position slider, the transport buttons and 「這小節怪怪的」. Holds no state. */
export function LocalTransportCard({
  idPrefix,
  partLabel,
  currentOccurrence,
  playhead,
  totalBeats,
  secondsAt,
  localPlaying,
  countInRemaining,
  audioReady,
  audioLoading,
  pendingPlay,
  onSeek,
  onPreviousMeasure,
  onNextMeasure,
  atStart,
  inLastMeasure,
  onTogglePlay,
  reportButton,
  reportPress,
}: LocalTransportCardProps) {
  const [status, statusText] = statusLine({ reportPress, audioLoading, pendingPlay, audioReady, localPlaying, countInRemaining });
  return (
    <section className="now-card local-transport-card">
      <div className="now-copy"><span>樂譜播放</span><strong>{measureLabel(currentOccurrence.printedNumber)}</strong><small>{currentOccurrence.pass > 1 ? `第 ${currentOccurrence.pass} 次` : partLabel}</small></div>
      {reportButton}
      <div className="time-readout">
        <ElapsedTime playhead={playhead} secondsAt={secondsAt} />
        <span>/ {formatSeconds(secondsAt(totalBeats))}</span>
      </div>
      <PositionSlider idPrefix={idPrefix} playhead={playhead} totalBeats={totalBeats} onSeek={onSeek} />
      <div className="transport">
        <button type="button" onClick={() => onSeek(0)} aria-label="回到開頭">⏮</button>
        <button type="button" className="measure-step" disabled={atStart} onClick={onPreviousMeasure} aria-label="上一小節" title="上一小節（←）">
          <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5m6-6-6 6 6 6" />
          </svg>
        </button>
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
        <button type="button" className="measure-step" disabled={inLastMeasure} onClick={onNextMeasure} aria-label="下一小節" title="下一小節（→）">
          <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12h14m-6-6 6 6-6 6" />
          </svg>
        </button>
      </div>
      <div className={`audio-status ${status}`} role="status"><span />{statusText}</div>
    </section>
  );
}
