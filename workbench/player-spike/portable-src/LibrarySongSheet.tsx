import type { LibraryFolder } from "../site/app/apiClient";
import { withPart } from "../site/app/instruments";
import { BUSY_SONG_STATUSES } from "../site/app/libraryFilter";
import {
  normalizePracticeStatus,
  PRACTICE_STATUS_OPTIONS,
  type PracticeStatus,
} from "../site/app/practiceStatus";
import { LibraryModalBackdrop } from "./LibraryDialogs";
import type { SongManifest } from "./songParser";

type LibrarySongSheetProps = {
  song: SongManifest;
  canWrite: boolean;
  /** A blocking task is running: every control is disabled. */
  locked: boolean;
  importingBackground: boolean;
  /** Every folder, in order; with none the sheet has no folder field. */
  folders: readonly LibraryFolder[];
  /** The folder this song is in, or null for 未分類. */
  folderId: string | null;
  /** Closes the sheet (also for a press on the backdrop and for Escape). */
  onClose: () => void;
  /** The actions below close the sheet themselves, except a file pick, which closes it once a file is chosen. */
  onPracticeStatus: (status: PracticeStatus) => void;
  onFolderChange: (folderId: string | null) => void;
  onReviewScore: () => void;
  onSelectPart: (partId: string) => void;
  onImportBackground: (file: File) => void;
  onCancel: () => void;
  onRetry: () => void;
  onDelete: () => void;
};

/**
 * Everything a song can do besides being opened, in the ⋯ sheet of its row: practice status,
 * folder, total score, which full-score part is its own, cancel or retry recognition, and 刪除曲目 as the last item.
 * It rises from the bottom on the phone and is a small dialog elsewhere. With no write access it
 * offers only what can be looked at. Holds no state.
 */
export function LibrarySongSheet({
  song,
  canWrite,
  locked,
  importingBackground,
  folders,
  folderId,
  onClose,
  onPracticeStatus,
  onFolderChange,
  onReviewScore,
  onSelectPart,
  onImportBackground,
  onCancel,
  onRetry,
  onDelete,
}: LibrarySongSheetProps) {
  const busy = BUSY_SONG_STATUSES.has(song.status);
  const failed = song.status === "error" || song.status === "cancelled";
  const practiceStatus = normalizePracticeStatus(song.practiceStatus);
  const selectedPart = song.partId
    ? song.detectedParts?.find((part) => part.id === song.partId)
    : undefined;
  const partSelectId = `cuescore-part-${song.id}`;
  const backgroundInputId = `cuescore-background-${song.id}`;
  const folderSelectId = `cuescore-folder-${song.id}`;
  return (
    <LibraryModalBackdrop sheet onDismiss={onClose}>
      {/* The dialog itself takes the focus when it opens; Tab then reaches the first control. */}
      {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
      <section className="song-sheet" role="dialog" aria-modal="true" aria-labelledby="song-sheet-title" tabIndex={-1} autoFocus>
        <div className="song-sheet-head">
          <h2 id="song-sheet-title">{song.title}</h2>
          <button type="button" className="dialog-close" aria-label="關閉" onClick={onClose}>✕</button>
        </div>
        {canWrite && !busy && (
          <div className="song-sheet-block">
            <span className="song-sheet-label">練習狀態</span>
            <div className="segmented practice-status-switch" role="group" aria-label={`${song.title} 練習狀態`}>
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
          </div>
        )}
        {canWrite && folders.length > 0 && (
          <label className="song-sheet-block" htmlFor={folderSelectId}>
            <span className="song-sheet-label">放進資料夾</span>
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
        )}
        {song.totalMusicXml && <p className="song-sheet-note">{song.backgroundStatus || withPart("總譜背景已加入，可與{part}同時播放", song.instrument)}</p>}
        {canWrite && song.totalMusicXml && Boolean(song.detectedParts?.length) && (
          <label className="song-sheet-block" htmlFor={partSelectId}>
            <span className="song-sheet-label">
              {selectedPart
                ? `${withPart("{part}聲部", song.instrument)}（目前：${selectedPart.name}，可隨時切換）`
                : song.partId
                  ? withPart("{part}聲部（可隨時切換）", song.instrument)
                  : withPart("總譜裡哪一軌是{part}？", song.instrument)}
            </span>
            <select
              id={partSelectId}
              name={`part-${song.id}`}
              value={song.partId ?? ""}
              disabled={locked}
              onChange={(event) => onSelectPart(event.target.value)}
            >
              <option value="" disabled>請選擇聲部</option>
              {song.detectedParts?.map((part) => <option value={part.id} key={part.id}>{part.name}{part.abbreviation ? `（${part.abbreviation}）` : ""}</option>)}
            </select>
          </label>
        )}
        {(song.totalPdf || (canWrite && ["review", "confirmed"].includes(song.status)) || (canWrite && (busy || failed))) && (
          <div className="song-sheet-items">
            {song.totalPdf && <button type="button" className="song-sheet-item" disabled={locked} onClick={onReviewScore}>查看總譜 PDF</button>}
            {canWrite && ["review", "confirmed"].includes(song.status) && (
              <label className={`song-sheet-item background-upload${locked ? " is-disabled" : ""}`} htmlFor={backgroundInputId}>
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
            {canWrite && busy && <button type="button" className="song-sheet-item" disabled={locked} onClick={onCancel}>取消辨識</button>}
            {canWrite && failed && <button type="button" className="song-sheet-item" disabled={locked} onClick={onRetry}>重新辨識</button>}
          </div>
        )}
        {canWrite && !busy && (
          <div className="song-sheet-items is-last">
            <button type="button" className="song-sheet-item is-danger" disabled={locked} onClick={onDelete}>刪除曲目</button>
          </div>
        )}
      </section>
    </LibraryModalBackdrop>
  );
}
