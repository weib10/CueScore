import type { ReactNode } from "react";
import { INSTRUMENTS, withPart, type InstrumentId } from "./instruments";

type MixCardProps = {
  idPrefix: string;
  /** The part being practised; it names the first slider. */
  instrument: InstrumentId;
  partVolume: number;
  backgroundVolume: number;
  hasBackground?: boolean;
  /** True while the full-score background XML is still loading after opening the song. */
  backgroundLoading?: boolean;
  /** Undefined outside developer mode, null for an ensemble passage. */
  automaticLead?: string | null;
  reportButton?: ReactNode;
  metronomeOn: boolean;
  countInOn: boolean;
  onToggleCountIn: () => void;
  /** Whether clarinets play with the recorded voice. */
  recordedClarinet: boolean;
  onPartVolumeChange: (volume: number) => void;
  onBackgroundVolumeChange: (volume: number) => void;
  onTogglePartMute: () => void;
  onToggleBackgroundMute: () => void;
  onToggleMetronome: () => void;
  onToggleRecordedClarinet: () => void;
  openAtLast: boolean;
  /** Given on the desktop only: the iPad and phone have this switch in their 譜面 menu. */
  onToggleOpenAtLast?: () => void;
};

/** Score mix: the part's and the ensemble's volume with mute, the automatic lead, and the score metronome. Holds no state. */
export function MixCard({
  idPrefix,
  instrument,
  partVolume,
  backgroundVolume,
  hasBackground,
  backgroundLoading = false,
  automaticLead,
  reportButton,
  metronomeOn,
  countInOn,
  onToggleCountIn,
  recordedClarinet,
  onPartVolumeChange,
  onBackgroundVolumeChange,
  onTogglePartMute,
  onToggleBackgroundMute,
  onToggleMetronome,
  onToggleRecordedClarinet,
  openAtLast,
  onToggleOpenAtLast,
}: MixCardProps) {
  return (
    <section className="control-card mix-card">
      <div className="section-heading"><span>樂譜混音</span>{reportButton ?? <small>播放中可調整</small>}</div>
      <div className="slider-row">
        <div className="slider-head">
          <label htmlFor={`${idPrefix}-part-volume`}><b className="track-dot part" />{INSTRUMENTS[instrument].label}</label>
          <button
            type="button"
            className={`mute-button${partVolume === 0 ? " is-muted" : ""}`}
            aria-pressed={partVolume === 0}
            aria-label={withPart(partVolume === 0 ? "取消靜音{part}" : "靜音{part}", instrument)}
            onClick={onTogglePartMute}
          >{partVolume === 0 ? "已靜音" : "靜音"}</button>
          <output>{Math.round(partVolume * 100)}%</output>
        </div>
        <input
          id={`${idPrefix}-part-volume`}
          name="partVolume"
          type="range"
          min="0"
          max="1"
          step=".01"
          value={partVolume}
          aria-label={withPart("{part}音量", instrument)}
          onChange={(event) => onPartVolumeChange(Number(event.target.value))}
        />
      </div>
      {hasBackground ? (
        <>
          <div className="slider-row">
            <div className="slider-head">
              <label htmlFor={`${idPrefix}-ensemble-volume`}><b className="track-dot ensemble" />樂團伴奏</label>
              <button
                type="button"
                className={`mute-button${backgroundVolume === 0 ? " is-muted" : ""}`}
                aria-pressed={backgroundVolume === 0}
                aria-label={backgroundVolume === 0 ? "取消靜音樂團伴奏" : "靜音樂團伴奏"}
                onClick={onToggleBackgroundMute}
              >{backgroundVolume === 0 ? "已靜音" : "靜音"}</button>
              <output>{Math.round(backgroundVolume * 100)}%</output>
            </div>
            <input
              id={`${idPrefix}-ensemble-volume`}
              name="ensembleVolume"
              type="range"
              min="0"
              max="1"
              step=".01"
              value={backgroundVolume}
              aria-label="樂團伴奏音量"
              onChange={(event) => onBackgroundVolumeChange(Number(event.target.value))}
            />
          </div>
          {automaticLead !== undefined && <div className="auto-lead-status"><span>自動突出旋律</span><b>{automaticLead ?? "此段為合奏"}</b></div>}
        </>
      ) : backgroundLoading ? (
        <div className="track-unavailable" role="status">正在載入總譜背景…</div>
      ) : <div className="track-unavailable">此曲尚未匯入樂團總譜</div>}
      <button type="button" className={`toggle-row${metronomeOn ? " is-on" : ""}`} onClick={onToggleMetronome} aria-pressed={metronomeOn}><span>跟譜打拍</span><b>{metronomeOn ? "開" : "關"}</b></button>
      <button type="button" className={`toggle-row${countInOn ? " is-on" : ""}`} onClick={onToggleCountIn} aria-pressed={countInOn} aria-label="播放前預備拍"><span>播放前預備拍</span><b>{countInOn ? "開" : "關"}</b></button>
      {instrument === "clarinet3" && (
        <button type="button" className={`toggle-row${recordedClarinet ? " is-on" : ""}`} onClick={onToggleRecordedClarinet} aria-pressed={recordedClarinet}><span>真人錄音音色</span><b>{recordedClarinet ? "開" : "關"}</b></button>
      )}
      {onToggleOpenAtLast && (
        <button type="button" className={`toggle-row${openAtLast ? " is-on" : ""}`} onClick={onToggleOpenAtLast} aria-pressed={openAtLast}><span>記住上次小節</span><b>{openAtLast ? "開" : "關"}</b></button>
      )}
    </section>
  );
}
