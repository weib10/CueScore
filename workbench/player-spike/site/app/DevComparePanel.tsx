import type { ChangeRange, CompareView, DevBaseline, MeasureChange } from "./measureCompare";

type DevComparePanelProps = {
  baseline: DevBaseline;
  /** The recognized score is on screen: it draws no measure boxes, so nothing here that chooses or explains them. */
  recognized: boolean;
  /** What the score source switch calls the original score in this layout. */
  originalName: string;
  view: CompareView;
  boxRanges: ChangeRange[];
  boxCount: number;
  /** null when the baseline has no MusicXML copy. */
  xmlRanges: ChangeRange[] | null;
  xmlCount: number;
  onViewChange: (view: CompareView) => void;
  onJump: (change: MeasureChange) => void;
};

const VIEWS: Array<[CompareView, string]> = [["after", "改動後"], ["before", "改動前"], ["both", "對照"]];

/** One list of changed measures: its count, then one button per range that jumps to the range's first measure. */
function changeList(name: string, noun: string, ranges: ChangeRange[], count: number, onJump: (change: MeasureChange) => void) {
  return (
    <div className="dev-change-list" role="group" aria-label={name}>
      <span className="dev-change-count">{`${noun} ${count}`}</span>
      {ranges.map((range) => (
        <button type="button" key={range.first.key} className="quiet-button dev-change" onClick={() => onJump(range.first)}>{range.label}</button>
      ))}
    </div>
  );
}

/**
 * Developer mode's comparison with the baseline, a strip above the score. With a baseline: which boxes to draw
 * (改動後, solid; 改動前, dashed; 對照, both) with a legend, the measures whose box changed and, when the baseline
 * has its MusicXML too, the measures whose MusicXML changed. Without one: a line saying so. Boxes are drawn on the
 * original score only: while the recognized score is shown the strip keeps just the MusicXML list (that score is
 * that MusicXML) and a line saying where the boxes are. The library reads the baseline before the player opens, so
 * the strip has its final height from the start. Holds no state.
 */
export function DevComparePanel({ baseline, recognized, originalName, view, boxRanges, boxCount, xmlRanges, xmlCount, onViewChange, onJump }: DevComparePanelProps) {
  const whereBoxesAre = `小節框的比對要切回「${originalName}」才看得到。`;
  if (baseline.state !== "ready") {
    const said = baseline.state === "none" ? "沒有改動前的基準檔" : "基準檔讀不到";
    return (
      <div className="dev-compare is-note" data-dev-view="compare">
        <p className="dev-compare-note">
          {recognized ? `${said}，小節框要切回「${originalName}」才看得到。` : `${said}，只畫目前的小節框。`}
        </p>
      </div>
    );
  }
  return (
    <div className="dev-compare" data-dev-view="compare">
      {recognized ? <p className="dev-compare-note">{whereBoxesAre}</p> : (
        <>
          <div className="segmented dev-compare-views" role="group" aria-label="小節框比對">
            {VIEWS.map(([value, label]) => (
              <button type="button" key={value} className={view === value ? "active" : ""} aria-pressed={view === value} onClick={() => onViewChange(value)}>{label}</button>
            ))}
          </div>
          <p className="dev-compare-legend">
            <span><i className="dev-swatch is-after" aria-hidden="true" />改動後</span>
            <span><i className="dev-swatch is-before" aria-hidden="true" />改動前</span>
            <span><i className="dev-swatch is-changed" aria-hidden="true" />有變</span>
          </p>
          {changeList("框有變的小節", "框有變", boxRanges, boxCount, onJump)}
        </>
      )}
      {xmlRanges && changeList("內容有變的小節", "內容有變", xmlRanges, xmlCount, onJump)}
    </div>
  );
}
