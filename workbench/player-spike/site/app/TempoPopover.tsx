import type { RefObject } from "react";
import { maximumPlaybackBpm, minimumPlaybackBpm } from "./playbackTempo";
import { TempoPresets, type TempoControlProps } from "./TempoCard";

type TempoPopoverProps = TempoControlProps & {
  id: string;
  panelRef: RefObject<HTMLDivElement | null>;
  /** Closes the panel: 完成 and Escape give the focus back to the BPM button, a tap beside the panel does not. */
  onClose: (refocus: boolean) => void;
};

/**
 * The tempo panel the bar's BPM opens (iPad and phone): presets, steps of 5 and reset.
 * The bar keeps its −/+ for steps of 1. Drawn only while open. Holds no state.
 */
export function TempoPopover({ id, panelRef, playbackBpm, songTempo, onChangeBpm, onClose }: TempoPopoverProps) {
  const atMinimum = playbackBpm <= minimumPlaybackBpm(songTempo.baseBpm);
  const atMaximum = playbackBpm >= maximumPlaybackBpm(songTempo.baseBpm);
  return (
    <>
      <div className="popover-scrim" role="presentation" onClick={() => onClose(false)} />
      <div className="popover-panel tempo-panel" id={id} ref={panelRef} role="dialog" aria-label="調整速度">
        <div className="tempo-panel-steps">
          <button type="button" disabled={atMinimum} onClick={() => onChangeBpm(playbackBpm - 5)} aria-label="BPM 減五">−5</button>
          <output className="tempo-panel-value" aria-live="polite"><b>{playbackBpm}</b><small>{atMinimum ? "BPM · 最低" : atMaximum ? "BPM · 最高" : "BPM"}</small></output>
          <button type="button" disabled={atMaximum} onClick={() => onChangeBpm(playbackBpm + 5)} aria-label="BPM 加五">+5</button>
        </div>
        <TempoPresets playbackBpm={playbackBpm} songTempo={songTempo} onChangeBpm={onChangeBpm} />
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
