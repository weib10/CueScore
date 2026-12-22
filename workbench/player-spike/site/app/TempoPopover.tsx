import type { SongTempo } from "./TempoCard";

type TempoPopoverProps = {
  id: string;
  playbackBpm: number;
  songTempo: SongTempo;
  onChangeBpm: (bpm: number) => void;
  /** Closes the panel: 完成 and Escape give the focus back to the BPM button, a tap beside the panel does not. */
  onClose: (refocus: boolean) => void;
};

/**
 * The tempo panel the bar's BPM opens (iPad and phone): steps of 5 and back to the score's own tempo; the bar keeps
 * its −/+ for steps of 1. Drawn only while open; a tap anywhere beside it closes it. Holds no state.
 */
export function TempoPopover({ id, playbackBpm, songTempo, onChangeBpm, onClose }: TempoPopoverProps) {
  return (
    <>
      <div className="popover-scrim" role="presentation" onClick={() => onClose(false)} />
      <div className="popover-panel tempo-panel" id={id} role="dialog" aria-label="調整速度">
        <div className="tempo-panel-steps">
          <button type="button" onClick={() => onChangeBpm(playbackBpm - 5)} aria-label="BPM 減五">−5</button>
          <output className="tempo-panel-value" aria-live="polite"><b>{playbackBpm}</b><small>BPM</small></output>
          <button type="button" onClick={() => onChangeBpm(playbackBpm + 5)} aria-label="BPM 加五">+5</button>
        </div>
        <button
          type="button"
          className="quiet-button tempo-panel-reset"
          disabled={playbackBpm === songTempo.bpm}
          onClick={() => onChangeBpm(songTempo.bpm)}
        >{playbackBpm === songTempo.bpm ? songTempo.label : `回到${songTempo.label}`}{songTempo.printed && <small>{songTempo.printed}</small>}</button>
        <button type="button" className="quiet-button popover-done" onClick={() => onClose(true)}>完成</button>
      </div>
    </>
  );
}
