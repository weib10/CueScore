import type { FormEvent, RefObject } from "react";
import type { LibraryFolder } from "../site/app/apiClient";
import { LibraryModalBackdrop } from "./LibraryDialogs";

type LibraryManageFoldersProps = {
  folders: readonly LibraryFolder[];
  /** Folder id to its song count. */
  counts: Readonly<Record<string, number>>;
  maxFolders: number;
  /** The folder whose name is being edited, if any. */
  editingId: string | null;
  /** The folder whose deletion waits for a second press, if any. */
  confirmingId: string | null;
  /** A request is in flight: every control is disabled. */
  busy: boolean;
  /** One line under the new-folder field: an error, or what the last action did. */
  error: string;
  message: string;
  listRef: RefObject<HTMLOListElement | null>;
  /** The new-folder form; the name is its "name" field. */
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
  onStartRename: (folderId: string) => void;
  /** The rename form; the new name is its "name" field. */
  onRename: (event: FormEvent<HTMLFormElement>, folderId: string) => void;
  onAskDelete: (folderId: string) => void;
  onDelete: (folderId: string) => void;
  /** Leaves renaming or the delete question. */
  onCancel: () => void;
  onMove: (folderId: string, step: -1 | 1) => void;
  onClose: () => void;
};

/**
 * 管理資料夾: create, rename, reorder (▲▼, no dragging) and delete folders. Deleting asks once
 * in the row itself and never deletes a song: its songs go back to 未分類. On the phone the
 * dialog rises from the bottom and only the list scrolls. Holds no state; the name fields are
 * uncontrolled and read from their forms.
 */
export function LibraryManageFolders({
  folders,
  counts,
  maxFolders,
  editingId,
  confirmingId,
  busy,
  error,
  message,
  listRef,
  onCreate,
  onStartRename,
  onRename,
  onAskDelete,
  onDelete,
  onCancel,
  onMove,
  onClose,
}: LibraryManageFoldersProps) {
  const full = folders.length >= maxFolders;
  return (
    <LibraryModalBackdrop sheet onDismiss={busy ? undefined : onClose}>
      <section className="manage-folders-modal" role="dialog" aria-modal="true" aria-labelledby="manage-folders-title">
        <div className="manage-folders-head">
          <div>
            <span className="eyebrow">管理資料夾</span>
            <h2 id="manage-folders-title">我的資料夾</h2>
            <p>刪除資料夾時，裡面的歌會回到「未分類」，不會被刪掉。一首歌只能放在一個資料夾。</p>
          </div>
          <button type="button" className="dialog-close" aria-label="關閉" disabled={busy} onClick={onClose}>✕</button>
        </div>
        <ol className="manage-folder-list" ref={listRef} aria-label="資料夾順序">
          {!folders.length && <li className="manage-folders-empty">還沒有資料夾。在下面輸入名稱建立第一個。</li>}
          {folders.map((folder, index) => {
            const editing = editingId === folder.id;
            const confirming = confirmingId === folder.id;
            const count = counts[folder.id] ?? 0;
            const moves = (
              <>
                <button type="button" className="manage-move manage-up" aria-label={`上移 ${folder.name}`} disabled={busy || editing || confirming || index === 0} onClick={() => onMove(folder.id, -1)}>▲</button>
                <button type="button" className="manage-move manage-down" aria-label={`下移 ${folder.name}`} disabled={busy || editing || confirming || index === folders.length - 1} onClick={() => onMove(folder.id, 1)}>▼</button>
              </>
            );
            if (editing) {
              return (
                <li className="manage-folder-row is-editing" key={folder.id}>
                  <form onSubmit={(event) => onRename(event, folder.id)}>
                    {moves}
                    <div className="manage-folder-name">
                      {/* Focus goes straight to the field the user just asked for. */}
                      {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
                      <input name="name" type="text" defaultValue={folder.name} maxLength={40} autoComplete="off" aria-label={`${folder.name} 的新名稱`} autoFocus disabled={busy} />
                    </div>
                    <button type="submit" className="manage-action-1 manage-save" disabled={busy}>儲存</button>
                    <button type="button" className="manage-action-2" disabled={busy} onClick={onCancel}>取消</button>
                  </form>
                </li>
              );
            }
            if (confirming) {
              return (
                <li className="manage-folder-row is-confirming" key={folder.id}>
                  {moves}
                  <p className="manage-folder-warning">刪除「{folder.name}」？裡面 {count} 首歌會回到「未分類」，歌不會被刪掉。</p>
                  <button type="button" className="manage-action-1" disabled={busy} onClick={onCancel}>取消</button>
                  <button type="button" className="manage-action-2 manage-danger" disabled={busy} onClick={() => onDelete(folder.id)}>刪除資料夾</button>
                </li>
              );
            }
            return (
              <li className="manage-folder-row" key={folder.id}>
                {moves}
                <div className="manage-folder-name"><span>{folder.name}</span><small>{count} 首</small></div>
                <button type="button" className="manage-action-1" aria-label={`改名 ${folder.name}`} disabled={busy} onClick={() => onStartRename(folder.id)}>改名</button>
                <button type="button" className="manage-action-2 manage-danger" aria-label={`刪除 ${folder.name}`} disabled={busy} onClick={() => onAskDelete(folder.id)}>刪除</button>
              </li>
            );
          })}
        </ol>
        <div className="manage-folders-foot">
          <form className="manage-folder-new" onSubmit={onCreate}>
            <label htmlFor="cuescore-new-folder-name">
              <span>新資料夾名稱</span>
              <input id="cuescore-new-folder-name" name="name" type="text" maxLength={40} placeholder="例如：合奏 C" autoComplete="off" disabled={busy || full} />
            </label>
            <button type="submit" className="primary-button" disabled={busy || full}>＋ 建立</button>
          </form>
          <p className={`manage-folders-status${error ? " is-error" : ""}`} role={error ? "alert" : "status"}>{error || message}</p>
          <p className="manage-folders-hint">1–40 個字，不能和別的資料夾重複；已建立 {folders.length}／{maxFolders} 個。</p>
        </div>
        <div className="modal-actions"><button type="button" className="primary-button" disabled={busy} onClick={onClose}>完成</button></div>
      </section>
    </LibraryModalBackdrop>
  );
}
