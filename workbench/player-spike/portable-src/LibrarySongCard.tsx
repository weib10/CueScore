import type { LibraryFolder } from "../site/app/apiClient";
import { BUSY_SONG_STATUSES } from "../site/app/libraryFilter";
import {
  normalizePracticeStatus,
  PRACTICE_STATUS_OPTIONS,
  practiceStatusLabel,
  type PracticeStatus,
} from "../site/app/practiceStatus";
import type { SongManifest } from "./songParser";

function cardStatusBadge(song: SongManifest): { tone: string; label: string } {
  if (song.status === "error" || song.status === "cancelled") return { tone: "error", label: "需要處理" };
  if (BUSY_SONG_STATUSES.has(song.status)) return { tone: "busy", label: "處理中" };
  const practiceStatus = normalizePracticeStatus(song.practiceStatus);
  return { tone: practiceStatus, label: practiceStatusLabel(practiceStatus) };
}

type LibrarySongCardProps = {
  song: SongManifest;
  canWrite: boolean;
  /** A blocking task is running somewhere: every button on the card is disabled. */
  locked: boolean;
  /** The busy message, given only when the running task is this card's. */
  busyMessage: string | null;
  opening: boolean;
  importingBackground: boolean;
  /** Every folder, in order; with none the card shows no folder row. */
  folders: readonly LibraryFolder[];
  /** The folder this song is in, or null for 未分類. */
  folderId: string | null;
  onFolderChange: (folderId: string | null) => void;
  onPracticeStatus: (status: PracticeStatus) => void;
  onOpen: () => void;
  onReviewScore: () => void;
  onSelectPart: (partId: string) => void;
  onImportBackground: (file: File) => void;
  onCancel: () => void;
  onRetry: () => void;
  onDelete: () => void;
};

/** One song in the library grid. Holds no state. */
export function LibrarySongCard({
  song,
  canWrite,
  locked,
  busyMessage,
  opening,
  importingBackground,
  folders,
  folderId,
  onFolderChange,
  onPracticeStatus,
  onOpen,
  onReviewScore,
  onSelectPart,
  onImportBackground,
  onCancel,
  onRetry,
  onDelete,
}: LibrarySongCardProps) {
  const busy = BUSY_SONG_STATUSES.has(song.status);
  const practiceStatus = normalizePracticeStatus(song.practiceStatus);
  const badge = cardStatusBadge(song);
  const selectedPart = song.clarinetPartId
    ? song.detectedParts?.find((part) => part.id === song.clarinetPartId)
    : undefined;
  const partSelectId = `cuescore-part-${song.id}`;
  const backgroundInputId = `cuescore-background-${song.id}`;
  const folderSelectId = `cuescore-folder-${song.id}`;
  const folderName = folders.find((folder) => folder.id === folderId)?.name ?? "未分類";
  return (
    <article className={`song-card${practiceStatus === "archived" ? " is-archived" : ""}`}>
      <div className="song-card-head">
        <div className="song-cover"><span>{song.pageUrls?.length || "–"} 頁</span><b>♪</b></div>
        <div className="song-info">
          <div className="song-info-head">
            <small>Clarinet 3</small>
            <span className={`song-status ${badge.tone}`}>{badge.label}</span>
          </div>
          <h3>{song.title}</h3>
          <p>{song.statusText}</p>
        </div>
      </div>
      {busy && <div className="processing-line"><span /></div>}
      {canWrite && !busy && (
        <div className="segmented practice-status-switch card-practice-switch" role="group" aria-label={`${song.title} 練習狀態`}>
          {PRACTICE_STATUS_OPTIONS.map((option) => (
            <button
              type="button"
              key={option.value}
              className={practiceStatus === option.value ? `active is-${option.value}` : ""}
              aria-pressed={practiceStatus === option.value}
              disabled={locked}
              onClick={() => {
                if (option.value !== practiceStatus) onPracticeStatus(option.value);
              }}
            >{option.label}</button>
          ))}
        </div>
      )}
      {folders.length > 0 && (canWrite ? (
        <label className="card-folder-row" htmlFor={folderSelectId}>
          <span>資料夾</span>
          <select
            id={folderSelectId}
            name={`folder-${song.id}`}
            aria-label={`${song.title} 的資料夾`}
            value={folderId ?? ""}
            disabled={locked}
            onChange={(event) => onFolderChange(event.target.value || null)}
          >
            <option value="">未分類</option>
            {folders.map((folder) => <option value={folder.id} key={folder.id}>{folder.name}</option>)}
          </select>
        </label>
      ) : (
        <p className="card-folder-row is-read-only"><span>資料夾</span><b>{folderName}</b></p>
      ))}
      {song.totalMusicXml && <p className="background-status">{song.backgroundStatus || "總譜背景已加入，可與 Clarinet 3 同時播放"}</p>}
      {canWrite && song.totalMusicXml && Boolean(song.detectedParts?.length) && (
        <label className="part-picker" htmlFor={partSelectId}>
          <span>
            {selectedPart
              ? `Clarinet 3 聲部（目前：${selectedPart.name}，可隨時切換）`
              : song.clarinetPartId
                ? "Clarinet 3 聲部（可隨時切換）"
                : "總譜裡哪一軌是 Clarinet 3？"}
          </span>
          <select
            id={partSelectId}
            name={`clarinetPart-${song.id}`}
            value={song.clarinetPartId ?? ""}
            disabled={locked}
            onChange={(event) => onSelectPart(event.target.value)}
          >
            <option value="" disabled>請選擇聲部</option>
            {song.detectedParts?.map((part) => <option value={part.id} key={part.id}>{part.name}{part.abbreviation ? `（${part.abbreviation}）` : ""}</option>)}
          </select>
        </label>
      )}
      {song.error && <p className="song-error">{song.error}</p>}
      <div className="card-actions">
        {song.totalPdf && <button disabled={locked} onClick={onReviewScore}>查看總譜 PDF</button>}
        <button
          className={`card-play${opening ? " is-loading" : ""}`}
          disabled={!song.musicXml || busy || locked}
          aria-busy={opening}
          onClick={onOpen}
        >{opening ? "正在開啟…" : "開啟練習"}</button>
        {canWrite && ["review", "confirmed"].includes(song.status) && (
          <label className={`background-upload${locked ? " is-disabled" : ""}`} htmlFor={backgroundInputId}>
            {importingBackground ? "正在匯入總譜…" : song.totalMusicXml ? "更換總譜" : "加入總譜"}
            <input
              id={backgroundInputId}
              name={`background-${song.id}`}
              type="file"
              accept=".musicxml,.xml,.mxl,application/vnd.recordare.musicxml+xml,application/vnd.recordare.musicxml"
              disabled={locked}
              aria-label={`為${song.title}匯入總譜 MusicXML`}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) onImportBackground(file);
              }}
            />
          </label>
        )}
        {canWrite && busy && <button className="danger-button" disabled={locked} onClick={onCancel}>取消辨識</button>}
        {canWrite && ["error", "cancelled"].includes(song.status) && <button disabled={locked} onClick={onRetry}>重新辨識</button>}
        {canWrite && !busy && <button className="danger-button" disabled={locked} onClick={onDelete}>刪除曲目</button>}
      </div>
      {busyMessage && <p className="card-busy" role="status">{busyMessage}</p>}
    </article>
  );
}
