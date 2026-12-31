import { boundedPlaybackBpm, maximumPlaybackBpm, minimumPlaybackBpm } from "./playbackTempo";

/** The song's own tempo (or the player's default), what to call it ("原速 80 BPM"), and the mark as printed when that is in other notes. */
export type SongTempo = { baseBpm: number; bpm: number; usesDefault: boolean; label: string; printed?: string };

export type TempoControlProps = {
  playbackBpm: number;
  songTempo: SongTempo;
  onChangeBpm: (bpm: number) => void;
};

const tempoPresetPercentages = [50, 75, 90, 100];

export function TempoPresets({ playbackBpm, songTempo, onChangeBpm }: TempoControlProps) {
  return (
    <div className="tempo-presets" role="group" aria-label="練習速度預設">
      {songTempo.usesDefault && <p>依預設速度 {Math.round(songTempo.baseBpm)} BPM 計算</p>}
      <div className="tempo-preset-buttons">
        {tempoPresetPercentages.map((percentage) => {
          const requestedBpm = Math.round(songTempo.baseBpm * percentage / 100);
          const bpm = boundedPlaybackBpm(requestedBpm, songTempo.bpm, songTempo.baseBpm);
          const limit = requestedBpm < bpm ? "最低" : requestedBpm > bpm ? "最高" : null;
          return (
            <button type="button" key={percentage} aria-pressed={!limit && bpm === playbackBpm} onClick={() => onChangeBpm(bpm)}>
              <strong>{percentage}%</strong>
              <small>{bpm} BPM</small>
              {limit && <small>{limit}</small>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Score tempo presets, fine adjustment and reset. Holds no state. */
export function TempoCard({ idPrefix, playbackBpm, songTempo, onChangeBpm }: TempoControlProps & { idPrefix: string }) {
  const minimumBpm = minimumPlaybackBpm(songTempo.baseBpm);
  const maximumBpm = maximumPlaybackBpm(songTempo.baseBpm);
  return (
    <section className="control-card">
      <div className="section-heading"><span>樂譜速度</span><output>{`${playbackBpm} BPM`}</output></div>
      <TempoPresets playbackBpm={playbackBpm} songTempo={songTempo} onChangeBpm={onChangeBpm} />
      <div className="bpm-controls">
        <button type="button" disabled={playbackBpm <= minimumBpm} onClick={() => onChangeBpm(playbackBpm - 1)} aria-label="BPM 減一">−1</button>
        <input
          id={`${idPrefix}-bpm`}
          name="playbackBpm"
          className="speed-slider"
          type="range"
          min={minimumBpm}
          max={maximumBpm}
          step="1"
          value={playbackBpm}
          onChange={(event) => onChangeBpm(Number(event.target.value))}
          aria-label="樂譜 BPM"
        />
        <button type="button" disabled={playbackBpm >= maximumBpm} onClick={() => onChangeBpm(playbackBpm + 1)} aria-label="BPM 加一">+1</button>
      </div>
      <div className="speed-ticks">
        <span>{minimumBpm} BPM</span>
        <button type="button" className="reset-bpm-button" onClick={() => onChangeBpm(songTempo.bpm)}>{songTempo.label}{songTempo.printed && <span>（{songTempo.printed}）</span>}</button>
        <span>{maximumBpm} BPM</span>
      </div>
      <div className="speed-preserved"><span>✓</span>速度改變時音高保持不變</div>
    </section>
  );
}
