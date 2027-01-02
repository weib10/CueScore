import type { FormEvent, ReactNode } from "react";
import type { LibraryFolder } from "../site/app/apiClient";
import { withPart, type InstrumentId } from "../site/app/instruments";
import { swallowSecondTap, type LibraryError } from "./LibraryErrorNotice";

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
  pdfName: string;
  readingPdf: boolean;
  sourcePageCount: number | null;
  pageStart: string;
  pageEnd: string;
  importError: LibraryError | null;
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
  pdfName,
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
        <div><span className="eyebrow">新增曲目</span><h2 id="import-title">{withPart("匯入{part}樂譜", instrument)}</h2><p>樂譜留在這台 PC 上辨識。</p></div>
        <label className="file-field" htmlFor="cuescore-import-part">
          <strong>{pdfName ? "重新選擇 PDF" : "＋　選擇分部譜 PDF"}</strong>
          <span>{pdfName || "選好檔案後，就能指定辨識頁數"}</span>
          <input id="cuescore-import-part" aria-label={withPart("{part}分部譜 PDF", instrument)} name="part" type="file" accept="application/pdf,.pdf" required disabled={readingPdf || importing} onChange={(event) => onPickPdf(event.currentTarget.files?.[0])} />
        </label>
        <div className="page-range-fields" hidden={!sourcePageCount}>
          <label htmlFor="cuescore-import-page-start"><span>起始頁</span><input id="cuescore-import-page-start" name="pageStart" type="number" inputMode="numeric" min="1" max={sourcePageCount ?? undefined} value={pageStart} disabled={!sourcePageCount} required onChange={(event) => onPageStart(event.target.value)} /></label>
          <label htmlFor="cuescore-import-page-end"><span>結束頁</span><input id="cuescore-import-page-end" name="pageEnd" type="number" inputMode="numeric" min={pageStart || "1"} max={sourcePageCount ?? undefined} value={pageEnd} disabled={!sourcePageCount} required onChange={(event) => onPageEnd(event.target.value)} /></label>
        </div>
        {readingPdf && <p className="import-note loading"><span className="busy-spinner" aria-hidden="true" />正在讀取 PDF 頁數…</p>}
        {importing && <p className="import-note loading"><span className="busy-spinner" aria-hidden="true" />正在複製 PDF 並開始辨識，請稍等…</p>}
        {sourcePageCount && <p className={`import-note ${sourcePageCount > 20 ? "range-warning" : ""}`}>這份 PDF 共 {sourcePageCount} 頁；只會保存並辨識上面選擇的範圍。{sourcePageCount > 20 ? ` ${withPart("頁數很多，請手動輸入{part}的結束頁。", instrument)}` : ""}</p>}
        <label htmlFor="cuescore-import-title"><span>曲名（可不填）</span><input id="cuescore-import-title" name="title" type="text" placeholder="會自動使用 PDF 檔名" /></label>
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
        <details className="import-video">
          <summary>加上 YouTube 伴奏連結（選填）</summary>
          <label htmlFor="cuescore-import-youtube-url">影片或播放清單網址<input id="cuescore-import-youtube-url" name="youtubeUrl" type="url" inputMode="url" placeholder="https://www.youtube.com/…" /></label>
        </details>
        <p className="import-note">需要樂團伴奏？加入後，在曲目的「⋯」選單匯入總譜。</p>
        {importError && (
          <div className="notice error" role="alert">
            <span>{importError.text}</span>
            {importError.retry && <button className="notice-retry" disabled={importing} onClick={swallowSecondTap}>重試</button>}
          </div>
        )}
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
        <div className="help-heading"><div><span className="eyebrow">CueScore</span><h2 id="help-title">練習指南</h2></div><button aria-label="關閉使用說明" onClick={onClose}>×</button></div>
        <div className="help-steps">
          <details><summary>怎麼找到要練的曲子？</summary><p>先選 Clarinet 3 或大提琴，手機在右上角「⋯」切換。輸入曲名，或依練習狀態篩選。搜尋框旁可切換清單和卡片。點曲名開譜，在曲目的「⋯」改練習狀態或刪除曲目。</p></details>
          <details><summary>如何反覆練一段？</summary><p>點起始小節，按 A。再點最後一小節，按 B。按播放就會反覆練這一段。要取消，按循環旁的「清除」或 ×。</p></details>
          <details><summary>怎麼調速度和伴奏音量？</summary><p>平板和手機按 BPM 數字旁的 − 或 ＋ 調速，打開「控制」的「混音」調音量。電腦用右側欄的樂譜速度與混音滑桿。聽到問題可按「這小節怪怪的」。</p></details>
          <details><summary>怎麼整理資料夾？</summary><p>按「管理資料夾」來建立、改名、排序或刪除，手機從右上角「⋯」進入。在曲目的「⋯」選單可把歌放進一個資料夾。刪除資料夾不會刪歌。</p></details>
          <details><summary>怎麼加入總譜？</summary><p>先新增分部譜 PDF，再從曲目的「⋯」選「加入總譜」，匯入 MusicXML（.musicxml、.xml 或 .mxl）就能一起播放。</p></details>
          <details><summary>怎麼配對 YouTube 影片？</summary><p>在曲庫右上角「更多」（手機為「⋯」）打開「YouTube 清單」加入連結。開啟樂譜，在 YouTube 伴奏搜尋影片，按「配對到這份樂譜」。影片與樂譜各自控制播放、時間和速度。</p></details>
          <details><summary>一直在載入怎麼辦？</summary><p>剛開譜時需要載入樂器聲音。按一次播放，準備好就會開始，不必重複按。使用 YouTube 伴奏時也請確認網路連線。</p></details>
          <details><summary>如何連接 iPad？</summary><p>同一個 Wi-Fi 下，在 iPad 開啟 PC 的區網網址。{ipadAccessUrl && <> <a href={ipadAccessUrl}>{ipadAccessUrl}</a> </>}第一次連線，輸入 PC 曲庫右上角「更多」裡的六位數配對碼。兩台裝置都連上 Tailscale 時，可用 PC 的 Tailscale IP 或完整 MagicDNS 名稱加上 :{serverPort}，驗證通過即可免配對。</p></details>
          <details><summary>網路、檔案與開源授權</summary><p>PDF 與辨識結果保留在 PC。YouTube 需要網路，只保存連結與配對。CueScore 以 AGPL-3.0-only 提供，不附任何擔保。下方可查閱授權與下載這一版的完整原始碼。</p></details>
        </div>
        <div className="help-actions"><div><a href="/使用說明.txt" target="_blank" rel="noreferrer">完整說明</a> · <a href="/LICENSE.txt" target="_blank" rel="noreferrer">授權</a> · <a href="/cuescore-source.tar.gz" download>原始碼</a></div><button className="primary-button" onClick={onClose}>我知道了</button></div>
      </section>
    </LibraryModalBackdrop>
  );
}
