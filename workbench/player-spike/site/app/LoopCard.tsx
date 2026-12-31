import { measureLabel } from "./measureBoxes";

type LoopCardProps = {
  /** Printed measure number of point A, or null when A is not set. */
  loopStartMeasure: number | null;
  /** Printed measure number of point B, or null when B is not set. */
  loopEndMeasure: number | null;
  onSetA: () => void;
  onSetB: () => void;
  onClearLoop: () => void;
};

/** The score's A–B loop. Holds no state. */
export function LoopCard({ loopStartMeasure, loopEndMeasure, onSetA, onSetB, onClearLoop }: LoopCardProps) {
  return (
    <section className="control-card loop-card">
      <div className="section-heading"><span>樂譜 A–B 循環</span><small>{loopStartMeasure !== null && loopEndMeasure !== null ? "已啟用" : "選擇練習範圍"}</small></div>
      <div className="loop-actions">
        <button type="button" className={loopStartMeasure !== null ? "marked" : ""} aria-pressed={loopStartMeasure !== null} onClick={onSetA}><b>A</b><span>{loopStartMeasure === null ? "設為起點" : measureLabel(loopStartMeasure)}</span></button>
        <div className="loop-connector" />
        <button type="button" className={loopEndMeasure !== null ? "marked" : ""} aria-pressed={loopEndMeasure !== null} onClick={onSetB}><b>B</b><span>{loopEndMeasure === null ? "設為終點" : measureLabel(loopEndMeasure)}</span></button>
      </div>
      <button type="button" className="clear-loop" onClick={onClearLoop} disabled={loopStartMeasure === null && loopEndMeasure === null}>清除循環</button>
    </section>
  );
}
