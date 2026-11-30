type MixCardProps = {
  idPrefix: string;
  clarinetVolume: number;
  backgroundVolume: number;
  hasBackground?: boolean;
  automaticLead: string | null;
  metronomeOn: boolean;
  onClarinetVolumeChange: (volume: number) => void;
  onBackgroundVolumeChange: (volume: number) => void;
  onToggleClarinetMute: () => void;
  onToggleBackgroundMute: () => void;
  onToggleMetronome: () => void;
};

/** Score mix: Clarinet 3 and ensemble volume with mute, the automatic lead, and the score metronome. Holds no state. */
export function MixCard({
  idPrefix,
  clarinetVolume,
  backgroundVolume,
  hasBackground,
  automaticLead,
  metronomeOn,
  onClarinetVolumeChange,
  onBackgroundVolumeChange,
  onToggleClarinetMute,
  onToggleBackgroundMute,
  onToggleMetronome,
}: MixCardProps) {
  return (
    <section className="control-card">
      <div className="section-heading"><span>樂譜混音</span><small>播放中可調整</small></div>
      <div className="slider-row">
        <div className="slider-head">
          <label htmlFor={`${idPrefix}-clarinet-volume`}><b className="track-dot clarinet" />Clarinet 3</label>
          <button
            type="button"
            className={`mute-button${clarinetVolume === 0 ? " is-muted" : ""}`}
            aria-pressed={clarinetVolume === 0}
            aria-label={clarinetVolume === 0 ? "取消靜音 Clarinet 3" : "靜音 Clarinet 3"}
            onClick={onToggleClarinetMute}
          >{clarinetVolume === 0 ? "已靜音" : "靜音"}</button>
          <output>{Math.round(clarinetVolume * 100)}%</output>
        </div>
        <input
          id={`${idPrefix}-clarinet-volume`}
          name="clarinetVolume"
          type="range"
          min="0"
          max="1"
          step=".01"
          value={clarinetVolume}
          aria-label="Clarinet 3 音量"
          onChange={(event) => onClarinetVolumeChange(Number(event.target.value))}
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
          <div className="auto-lead-status"><span>自動突出旋律</span><b>{automaticLead ?? "此段為合奏"}</b></div>
        </>
      ) : <div className="track-unavailable">此曲尚未匯入樂團總譜</div>}
      <button type="button" className={`toggle-row${metronomeOn ? " is-on" : ""}`} onClick={onToggleMetronome} aria-pressed={metronomeOn}><span>跟譜打拍</span><b>{metronomeOn ? "開" : "關"}</b></button>
    </section>
  );
}
