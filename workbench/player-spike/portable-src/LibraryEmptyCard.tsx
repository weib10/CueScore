import { practiceStatusLabel, type PracticeFilter, type PracticeStatus } from "../site/app/practiceStatus";

type LibraryEmptyLibraryCardProps = {
  canWrite: boolean;
  busy: boolean;
  onOpenImport: () => void;
};

/** The card shown when the library has no songs at all. Holds no state. */
export function LibraryEmptyLibraryCard({ canWrite, busy, onOpenImport }: LibraryEmptyLibraryCardProps) {
  return (
    <article className="song-card empty-card">
      <div className="song-card-head">
        <div className="song-cover"><span>開始</span><b>♬</b></div>
        <div className="song-info"><small>私人曲庫目前是空的</small><h3>加入第一份 Clarinet 3 樂譜</h3><p>PDF 只會保存在執行練習室的 PC。</p></div>
      </div>
      {canWrite && <button className="card-play" disabled={busy} onClick={onOpenImport}>＋ 新增樂譜</button>}
    </article>
  );
}

type LibraryNoMatchCardProps = {
  practiceFilter: PracticeFilter;
  onShowAll: () => void;
};

/** The card shown when songs exist but none passes the filters. Holds no state. */
export function LibraryNoMatchCard({ practiceFilter, onShowAll }: LibraryNoMatchCardProps) {
  return (
    <article className="song-card empty-card">
      <div className="song-card-head">
        <div className="song-cover"><span>篩選</span><b>♪</b></div>
        <div className="song-info"><small>沒有符合的曲目</small><h3>「{practiceStatusLabel(practiceFilter as PracticeStatus)}」目前沒有曲目</h3><p>可以在曲目卡片上切換練習狀態，或切回「全部」查看所有樂譜。</p></div>
      </div>
      <button type="button" className="card-play" onClick={onShowAll}>顯示全部曲目</button>
    </article>
  );
}
