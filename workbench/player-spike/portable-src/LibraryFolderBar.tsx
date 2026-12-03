import type { RefObject } from "react";
import type { LibraryFolder } from "../site/app/apiClient";
import { ALL_FOLDERS, UNFILED_FOLDER, type FolderCounts, type FolderSelection } from "../site/app/libraryFilter";

type LibraryFolderBarProps = {
  folders: readonly LibraryFolder[];
  /** Every song in each folder: search and the practice-status pills never change these. */
  counts: FolderCounts;
  selection: FolderSelection;
  canWrite: boolean;
  busy: boolean;
  /** The row of folder buttons: on the phone it scrolls sideways and LibraryApp keeps the selected one in view. */
  scrollRef: RefObject<HTMLDivElement | null>;
  onSelect: (selection: FolderSelection) => void;
  onManage: () => void;
};

function FolderIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M1.5 4.2c0-.7.6-1.2 1.2-1.2h3.1l1.4 1.5h6.1c.7 0 1.2.6 1.2 1.2v6.1c0 .7-.6 1.2-1.2 1.2H2.7c-.7 0-1.2-.6-1.2-1.2z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * The folder row: 全部, the folders in their order, 未分類 (only once a folder exists), each
 * with its song count, and 管理資料夾 for devices that may write. Holds no state.
 */
export function LibraryFolderBar({
  folders,
  counts,
  selection,
  canWrite,
  busy,
  scrollRef,
  onSelect,
  onManage,
}: LibraryFolderBarProps) {
  const chip = (value: FolderSelection, label: string, count: number, kind: string) => (
    <button
      type="button"
      key={value}
      className={`folder-chip ${kind}${selection === value ? " active" : ""}`}
      aria-pressed={selection === value}
      onClick={() => onSelect(value)}
    >
      {kind === "folder" && <FolderIcon />}
      <span>{label}</span>
      <b>{count}</b>
    </button>
  );
  return (
    <div className="folder-bar">
      <span className="filter-label" aria-hidden="true">資料夾</span>
      <div className="folder-scroll" role="group" aria-label="依資料夾篩選曲目" ref={scrollRef}>
        {chip(ALL_FOLDERS, "全部", counts.all, "all")}
        {folders.map((folder) => chip(folder.id, folder.name, counts.byFolder[folder.id] ?? 0, "folder"))}
        {folders.length > 0 && chip(UNFILED_FOLDER, "未分類", counts.unfiled, "unfiled")}
      </div>
      {canWrite && <button type="button" className="manage-folders-button" disabled={busy} onClick={onManage}>管理資料夾</button>}
    </div>
  );
}
