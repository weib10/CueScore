# CueScore — Windows

正式原始碼是這個 Git repository；正式服務在服務 PC 的 C:\CueScore\單簧管練習室。
2026-11-23 起，修改、測試和建置都在另一台 Windows 開發機進行，服務 PC 只跑部署好的版本，不在上面直接改程式。
全程只需要 Windows，不需要 Apple 工具。
歷史稽核與研究報告僅供參考，不是建置或部署指令。

## 執行

登入 Windows 後，工作排程器的 CueScore Player 自動啟動。
本機瀏覽 http://127.0.0.1:3000/ 。iPad 使用同區網 IP 或 Tailscale 網址。
停止及啟動服務：

```powershell
Stop-ScheduledTask 'CueScore Player'
Start-ScheduledTask 'CueScore Player'
```

手動除錯前先停止排程，再執行安裝目錄的 start-windows.cmd。

## Windows 通知區狀態圖示

安裝目錄執行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install-tray.ps1`，
會建立目前使用者登入時啟動的 `CueScore Tray` 排程，並立即顯示通知區的 C 圖示。
Windows 可能把圖示放在右下角向上箭頭內，可拖到工作列常駐。
綠色代表健康檢查全部通過，黃色代表服務已回應但有項目未就緒，紅色代表連線失敗或逾時。
每 10 秒檢查一次；此狀態代表服務健康，播放聲音仍須從 CueScore 確認。
雙擊看狀態與版本；右鍵可開啟 CueScore、查看記錄，或在服務停止時啟動播放器。
關閉狀態視窗會收回通知區；結束圖示不會停止播放器。
此工具獨立於播放器，不需要重啟播放器即可安裝。
移除時停止並刪除 `CueScore Tray` 排程即可。

## 開發與測試

使用 Python 3.12、Node.js 22.13+、pnpm 10.17.1。

```powershell
cd workbench/player-spike/site
pnpm install --frozen-lockfile
cd ../../..
.\test-windows.ps1 -Python 'C:\CueScore\單簧管練習室\homr-runtime\Scripts\python.exe'
```

獨立測試環境只需要 Python 的 pypdfium2 5.14.0 與 Pillow；測試不載入真實曲庫或 OMR 模型。
完整辨識環境使用 windows/homr-requirements.lock，最後重新安裝 opencv-python==5.0.0.93，避免與 headless 套件共用檔案衝突。
PDF 直讀的測試（test_vector_read.py）需要 PyMuPDF 和 fontTools；`-Python` 那個環境沒有時會跳過，用 `-PdfReaderPython <直讀環境的 python.exe>` 另外跑。
PYTHONUTF8=1 必須在啟動辨識子程序時設定，轉接層同時明確指定 pipe 的 UTF-8。

## 匯入分部譜：直讀與辨識

排譜軟體匯出的 PDF 裡，音符本來就是字型和線條。匯入時先由 `read_vector_part.py`（`vector_read/`）直接讀出音符、速度、力度和小節框，不經過圖片辨識；掃描、總譜或看不懂的 PDF 才交給 homr。
直讀讀不到、當掉或逾時都會改用 homr，不影響匯入；結果和沒把握的小節寫在曲目資料夾的 `clarinet3-reader.log`。
它在自己的 Python 環境裡執行，位置是安裝目錄旁邊的 `pdf-reader-1`，安裝指令在 `windows/pdf-reader-requirements.lock` 開頭。沒有安裝時每首都用 homr，`/api/health` 的 `pdfReaderReady` 會是 false。

## 建置

輸出目錄必須不存在。預設使用本來源中的公開音色資產；不依賴舊稽核目錄或另一台電腦。
可用 --assets 指定其他已驗證的公開資產目錄，絕不能指向私人 library；原始樂譜不參與建置。

```powershell
python -B build-windows.py --output C:\CueScore\releases\next
python -B C:\CueScore\releases\next\test_source_archive.py
```

輸出含完整 Windows 應用程式與公開來源包；沿用正式安裝的 homr-runtime，不複製或重建曲庫。
來源包使用白名單輸出，DEPLOYMENT.json 記錄應用檔及前端資產雜湊。
發布檔與公開來源的白名單只寫在 release-files.json；建置與兩個 verifier 都讀它，新增要發布或公開的檔案只改這一處。
Windows 整合由 windows/run-windows.py 提供；後端的 PDF 入口必須透過它啟用。

## 部署邊界

先完成測試，確認沒有正在辨識的曲目，再停止排程並備份應用檔。
替換 server.py、run-windows.py、song_opening.py、read_vector_part.py、vector_read/、start-windows.cmd、build-info.json、測試與 public-site 應用資產，重新啟動並驗證版本。
啟動失敗須回復應用檔。保留 library、youtube-library.json、cache、access-control.json；不得讀取、複製或輸出配對憑證。
所有原始 PDF 唯讀，任何樂譜不得放入原始碼版控或上傳。
每首曲目的練習狀態（練習中、待練、不練了）記錄在曲庫 manifest.json，播放器顯示原始分部譜；網址加上 `?dev=1` 進入開發者模式，才能切換檢視辨識樂譜。

授權：AGPL-3.0-only，無擔保。第三方授權見 THIRD_PARTY_NOTICES.md。
