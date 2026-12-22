/** The song's own tempo (or the player's default), what to call it ("原速 80 BPM"), and the mark as printed when that is in other notes. */
export type SongTempo = { bpm: number; label: string; printed?: string };

type TempoCardProps = {
  idPrefix: string;
  playbackBpm: number;
  maximumBpm: number;
  songTempo: SongTempo;
  onChangeBpm: (bpm: number) => void;
};

/** Score tempo: BPM −1 / slider / +1 and back to the original tempo. Holds no state. */
export function TempoCard({ idPrefix, playbackBpm, maximumBpm, songTempo, onChangeBpm }: TempoCardProps) {
  return (
    <section className="control-card">
      <div className="section-heading"><span>樂譜速度</span><output>{`${playbackBpm} BPM`}</output></div>
      <div className="bpm-controls">
        <button type="button" onClick={() => onChangeBpm(playbackBpm - 1)} aria-label="BPM 減一">−1</button>
        <input
          id={`${idPrefix}-bpm`}
          name="playbackBpm"
          className="speed-slider"
          type="range"
          min="30"
          max={maximumBpm}
          step="1"
          value={playbackBpm}
          onChange={(event) => onChangeBpm(Number(event.target.value))}
          aria-label="樂譜 BPM"
        />
        <button type="button" onClick={() => onChangeBpm(playbackBpm + 1)} aria-label="BPM 加一">+1</button>
      </div>
      <div className="speed-ticks">
        <span>30 BPM</span>
        <button type="button" className="reset-bpm-button" onClick={() => onChangeBpm(songTempo.bpm)}>{songTempo.label}{songTempo.printed && <span>（{songTempo.printed}）</span>}</button>
        <span>{maximumBpm} BPM</span>
      </div>
      <div className="speed-preserved"><span>✓</span>速度改變時音高保持不變</div>
    </section>
  );
}
