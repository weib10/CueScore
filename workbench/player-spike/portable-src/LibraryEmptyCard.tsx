import { APP_NAME } from "../site/app/appBrand";
import { withPart, type InstrumentId } from "../site/app/instruments";
import { practiceStatusLabel, type PracticeFilter, type PracticeStatus } from "../site/app/practiceStatus";

type LibraryEmptyLibraryCardProps = {
  /** The instrument whose library is showing (and is empty). */
  instrument: InstrumentId;
  canWrite: boolean;
  busy: boolean;
  onOpenImport: () => void;
};

/** The card shown when the instrument's library has no songs at all. Holds no state. */
export function LibraryEmptyLibraryCard({ instrument, canWrite, busy, onOpenImport }: LibraryEmptyLibraryCardProps) {
  return (
    <article className="song-card empty-card">
      <div className="song-card-head">
        <div className="song-cover"><span>開始</span><b>♬</b></div>
        <div className="song-info"><small>私人曲庫目前是空的</small><h3>{withPart("加入第一份{part}樂譜", instrument)}</h3><p>PDF 只會保存在執行 {APP_NAME} 的 PC。</p></div>
      </div>
      {canWrite && <button className="card-play" disabled={busy} onClick={onOpenImport}>＋ 新增樂譜</button>}
    </article>
  );
}

type LibraryNoMatchCardProps = {
  /** null while showing every folder; otherwise the folder's name, or 未分類. */
  folderName: string | null;
  practiceFilter: PracticeFilter;
  /** The applied title search, as typed. */
  query: string;
  canWrite: boolean;
  onSearchAllFolders: () => void;
  onClearSearch: () => void;
  onShowAllStatuses: () => void;
  onShowAllSongs: () => void;
};

/**
 * The card shown when songs exist but none passes the folder, practice-status and search
 * filters: it names the filters and offers the way out of each. Holds no state.
 */
export function LibraryNoMatchCard({
  folderName,
  practiceFilter,
  query,
  canWrite,
  onSearchAllFolders,
  onClearSearch,
  onShowAllStatuses,
  onShowAllSongs,
}: LibraryNoMatchCardProps) {
  const searching = query.trim().length > 0;
  const scope = folderName === null ? "全部曲目" : `「${folderName}」`;
  const statusLabel = practiceFilter === "all" ? "全部" : practiceStatusLabel(practiceFilter as PracticeStatus);
  const conditions = `資料夾「${folderName ?? "全部"}」・練習狀態「${statusLabel}」${searching ? `・搜尋「${query.trim()}」` : ""}`;
  const emptyFolder = !searching && practiceFilter === "all" && folderName !== null;
  return (
    <article className="song-card empty-card">
      <div className="song-card-head">
        <div className="song-cover"><span>{searching ? "搜尋" : "篩選"}</span><b>♪</b></div>
        <div className="song-info">
          <small>沒有符合的曲目</small>
          <h3>{searching ? `${scope}裡找不到「${query.trim()}」` : `${scope}目前沒有符合的曲目`}</h3>
          <p>目前條件：{conditions}</p>
          {emptyFolder && <p>{canWrite ? "在其他曲目的「⋯」選單選這個資料夾，就會放進來。" : "請在可以編輯的裝置上把曲目放進這個資料夾。"}</p>}
        </div>
      </div>
      <div className="empty-actions">
        {searching && folderName !== null && <button type="button" className="card-play" onClick={onSearchAllFolders}>在全部資料夾找</button>}
        {searching && <button type="button" onClick={onClearSearch}>清除搜尋</button>}
        {practiceFilter !== "all" && <button type="button" onClick={onShowAllStatuses}>顯示全部練習狀態</button>}
        {emptyFolder && <button type="button" className="card-play" onClick={onShowAllSongs}>顯示全部曲目</button>}
      </div>
    </article>
  );
}
