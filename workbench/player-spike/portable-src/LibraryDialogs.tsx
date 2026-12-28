import type { FormEvent, ReactNode } from "react";
import type { LibraryFolder } from "../site/app/apiClient";
import { withPart, type InstrumentId } from "../site/app/instruments";

/**
 * The library's simple dialogs: import a score, the YouTube source and help. The library
 * owns every value they show; these hold no state.
 */

type BackdropProps = {
  /** Called for a press on the backdrop itself (not inside the dialog); omit to ignore those. */
  onDismiss?: () => void;
  /** On the phone the dialog rises from the bottom edge instead of sitting in the middle. */
  sheet?: boolean;
  children: ReactNode;
};

export function LibraryModalBackdrop({ onDismiss, sheet = false, children }: BackdropProps) {
  return (
    <div className={`modal-backdrop${sheet ? " is-sheet" : ""}`} role="presentation" onMouseDown={(event) => {
      if (event.target !== event.currentTarget) return;
      // No default: the press must not take the focus away from where a closing dialog sends it back.
      event.preventDefault();
      onDismiss?.();
    }}>
      {children}
    </div>
  );
}

type LibraryImportDialogProps = {
  /** The instrument whose library is showing: the new song is that instrument's. */
  instrument: InstrumentId;
  importing: boolean;
  readingPdf: boolean;
  sourcePageCount: number | null;
  pageStart: string;
  pageEnd: string;
  importError: string;
  /** The instrument's folders, in order; with none the dialog shows no folder field. */
  folders: readonly LibraryFolder[];
  /** The folder the new song goes into, or null for 未分類. */
  folderId: string | null;
  onFolderChange: (folderId: string | null) => void;
  onPickPdf: (file: File | undefined) => void;
  onPageStart: (value: string) => void;
  onPageEnd: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
};

export function LibraryImportDialog({
  instrument,
  importing,
  readingPdf,
  sourcePageCount,
  pageStart,
  pageEnd,
  importError,
  folders,
  folderId,
  onFolderChange,
  onPickPdf,
  onPageStart,
  onPageEnd,
  onSubmit,
  onClose,
}: LibraryImportDialogProps) {
  return (
    <LibraryModalBackdrop sheet onDismiss={importing ? undefined : onClose}>
      <form className="import-modal" role="dialog" aria-modal="true" aria-labelledby="import-title" onSubmit={onSubmit}>
        <div><span className="eyebrow">新增曲目</span><h2 id="import-title">{withPart("匯入{part}樂譜", instrument)}</h2><p>{withPart("{part}會留在這台 PC 辨識；YouTube 只保存連結。", instrument)}</p></div>
        <label htmlFor="cuescore-import-title"><span>曲名（可不填）</span><input id="cuescore-import-title" name="title" type="text" placeholder="會自動使用 PDF 檔名" /></label>
        <label className="file-field" htmlFor="cuescore-import-part"><span>{withPart("{part}分部譜 PDF", instrument)} <b>必要</b></span><input id="cuescore-import-part" name="part" type="file" accept="application/pdf,.pdf" required onChange={(event) => onPickPdf(event.currentTarget.files?.[0])} /></label>
        <div className="page-range-fields">
          <label htmlFor="cuescore-import-page-start"><span>起始頁</span><input id="cuescore-import-page-start" name="pageStart" type="number" inputMode="numeric" min="1" max={sourcePageCount ?? undefined} value={pageStart} disabled={!sourcePageCount} required onChange={(event) => onPageStart(event.target.value)} /></label>
          <label htmlFor="cuescore-import-page-end"><span>結束頁</span><input id="cuescore-import-page-end" name="pageEnd" type="number" inputMode="numeric" min={pageStart || "1"} max={sourcePageCount ?? undefined} value={pageEnd} disabled={!sourcePageCount} required onChange={(event) => onPageEnd(event.target.value)} /></label>
        </div>
        {readingPdf && <p className="import-note loading"><span className="busy-spinner" aria-hidden="true" />正在讀取 PDF 頁數…</p>}
        {importing && <p className="import-note loading"><span className="busy-spinner" aria-hidden="true" />正在複製 PDF 並開始辨識，請稍等…</p>}
        {sourcePageCount && <p className={`import-note ${sourcePageCount > 20 ? "range-warning" : ""}`}>這份 PDF 共 {sourcePageCount} 頁；只會保存並辨識上面選擇的範圍。{sourcePageCount > 20 ? ` ${withPart("頁數很多，請手動輸入{part}的結束頁。", instrument)}` : ""}</p>}
        {folders.length > 0 && (
          <label htmlFor="cuescore-import-folder">
            <span>放進資料夾</span>
            {/* No name: the folder goes to the server through postImport, never as an empty form field. */}
            <select id="cuescore-import-folder" value={folderId ?? ""} disabled={importing} onChange={(event) => onFolderChange(event.target.value || null)}>
              <option value="">未分類</option>
              {folders.map((folder) => <option value={folder.id} key={folder.id}>{folder.name}</option>)}
            </select>
          </label>
        )}
        {folders.length > 0 && <p className="import-note">{folderId ? `新曲目會放進「${folders.find((folder) => folder.id === folderId)?.name ?? "未分類"}」；可以改。` : "新曲目不放進任何資料夾（未分類）；可以改。"}</p>}
        <label htmlFor="cuescore-import-youtube-url"><span>YouTube 影片或播放清單 <small>可稍後設定</small></span><input id="cuescore-import-youtube-url" name="youtubeUrl" type="url" inputMode="url" placeholder="https://www.youtube.com/…" /></label>
        <p className="import-note">{withPart("這裡先放{part} PDF；曲目建立後，可在曲目的「⋯」選單用「加入總譜」匯入 .musicxml、.xml 或 .mxl，和{part}同時播放。", instrument)}</p>
        {importError && <div className="notice error" role="alert">{importError}</div>}
        <div className="modal-actions"><button type="button" className="quiet-button" disabled={importing} onClick={onClose}>取消</button><button className="primary-button" disabled={importing || readingPdf || !sourcePageCount || !pageStart || !pageEnd}>{importing ? "正在加入…" : "加入並辨識"}</button></div>
      </form>
    </LibraryModalBackdrop>
  );
}

type LibraryYouTubeDialogProps = {
  playlistUrl: string;
  saving: boolean;
  error: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
};

export function LibraryYouTubeDialog({ playlistUrl, saving, error, onSubmit, onClose }: LibraryYouTubeDialogProps) {
  return (
    <LibraryModalBackdrop onDismiss={saving ? undefined : onClose}>
      <form className="import-modal" role="dialog" aria-modal="true" aria-labelledby="youtube-source-title" onSubmit={onSubmit}>
        <div><span className="eyebrow">播放來源</span><h2 id="youtube-source-title">YouTube 影片／播放清單</h2><p>這裡只加入來源；開啟樂譜後，再明確選擇哪支影片屬於它。</p></div>
        <label htmlFor="cuescore-youtube-source-url"><span>YouTube 連結</span><input id="cuescore-youtube-source-url" name="youtubeUrl" type="url" inputMode="url" defaultValue={playlistUrl} placeholder="https://www.youtube.com/playlist?list=…" required /></label>
        {error && <div className="notice error" role="alert">{error}</div>}
        <div className="modal-actions"><button type="button" className="quiet-button" disabled={saving} onClick={onClose}>取消</button><button className="primary-button" disabled={saving}>{saving ? "正在儲存…" : "儲存連結"}</button></div>
      </form>
    </LibraryModalBackdrop>
  );
}

type LibraryHelpDialogProps = {
  serverPort: string;
  /** The address another device should open, when this one knows a non-loopback one. */
  ipadAccessUrl?: string;
  onClose: () => void;
};

export function LibraryHelpDialog({ serverPort, ipadAccessUrl, onClose }: LibraryHelpDialogProps) {
  return (
    <LibraryModalBackdrop onDismiss={onClose}>
      <section className="help-modal" role="dialog" aria-modal="true" aria-labelledby="help-title">
        <div className="help-heading"><div><span className="eyebrow">使用指南</span><h2 id="help-title">怎麼使用</h2></div><button aria-label="關閉使用說明" onClick={onClose}>×</button></div>
        <ol className="help-steps">
          <li><b>選聲部與歌</b><span>曲庫上方的「Clarinet 3｜大提琴」切換聲部（手機在「⋯」選單裡），每個聲部有自己的曲目和資料夾。在曲庫點曲名看譜；搜尋框旁可切換「清單」或「卡片」。可用上方篩選，和曲目「⋯」選單裡的練習狀態標記「練習中／待練／不練了」。</span></li>
          <li><b>資料夾與搜尋</b><span>上方「資料夾」一列只看某一組歌；「管理資料夾」可以建立、改名、排順序或刪除（刪掉資料夾不會刪歌）。用曲目「⋯」選單裡的「放進資料夾」把歌放進去，搜尋框打曲名就能找。</span></li>
          <li><b>總譜同播</b><span>在曲目的「⋯」選單點「加入總譜」，匯入 MusicXML（.musicxml、.xml 或 .mxl）。曲目要刪除也在這個選單的最後一項。</span></li>
          <li><b>配對 YouTube</b><span>在樂譜裡搜尋正確影片，點「配對到這份樂譜」；其他曲目不會出現在播放清單。</span></li>
          <li><b>獨立控制</b><span>YouTube 和樂譜各有自己的播放鍵、時間軸與速度，可同時播放。</span></li>
          <li><b>看到轉圈圈</b><span>表示還在載入，等一下就好，不用重複點。按鈕會自己暫時停用。</span></li>
        </ol>
        <div className="help-notes"><p><b>載入中：</b>剛開啟樂譜時會先載入樂器聲音。這時按 ▶ 也沒關係，準備好就會自動開始播放。</p><p><b>網路：</b>YouTube 伴奏需要網路；PDF 與辨識結果仍留在 PC。</p><p><b>iPad：</b>同 Wi-Fi 使用 PC 顯示的區網網址，第一次需輸入配對碼。兩台裝置連上 Tailscale 後，改用 PC 的 Tailscale IP 或完整 MagicDNS 名稱加上 :{serverPort}；驗證通過即可免配對。{ipadAccessUrl && <> <a href={ipadAccessUrl}>{ipadAccessUrl}</a></>}</p><p><b>開源：</b>CueScore 以 AGPL-3.0-only 提供、不附任何擔保；你可查看授權與下載這一版的完整原始碼。</p></div>
        <div className="help-actions"><div><a href="/使用說明.txt" target="_blank" rel="noreferrer">完整說明</a> · <a href="/LICENSE.txt" target="_blank" rel="noreferrer">授權</a> · <a href="/cuescore-source.tar.gz" download>原始碼</a></div><button className="primary-button" onClick={onClose}>我知道了</button></div>
      </section>
    </LibraryModalBackdrop>
  );
}
