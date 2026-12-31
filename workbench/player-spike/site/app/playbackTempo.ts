/** Keep the score's own tempo available even when it falls outside the usual practice range. */
export const minimumPlaybackBpm = (songBpm: number): number => Math.min(30, Math.max(1, Math.round(songBpm)));
export const maximumPlaybackBpm = (songBpm: number): number => Math.max(240, Math.ceil(songBpm / 10) * 10);

export const boundedPlaybackBpm = (value: number, fallback: number, songBpm: number): number => {
  const rounded = Math.round(Number.isFinite(value) ? value : fallback);
  return Math.max(minimumPlaybackBpm(songBpm), Math.min(maximumPlaybackBpm(songBpm), rounded));
};
