# Player web UI

這是 CueScore 的 React / Vinext 前端與播放核心。日常本機版由上一層的 `build-portable.command` 以 esbuild 包成靜態資產，再由 Python 後端提供曲庫 API。

本目錄不是可獨立部署的雲端網站：完整功能依賴 Mac 本機的 PDFKit、homr、私人曲庫與配對 API。

```bash
pnpm install --frozen-lockfile
pnpm run build
node --experimental-vm-modules --test tests/*.test.mjs
pnpm exec tsc --noEmit
pnpm exec eslint . --ignore-pattern dist --ignore-pattern .next --ignore-pattern public
```

測試只使用 `workbench/player-spike/fixtures/` 的人工 fixture，不得把真實樂譜放入 `public/`。

## 瀏覽器 E2E（Playwright）

- 跑法：在 repo 根目錄 `.\test-e2e.ps1 -Python <python.exe>`（只跑部分視窗加 `-Project 'chromium-desktop,webkit-phone'`）。它用 `build-windows.py` 建正式包到暫存目錄、產生假曲庫、在 127.0.0.1 起真的服務再跑測試，結束一定關服務、清暫存；不在 `test-windows.ps1` 裡。第一次要先 `pnpm exec playwright install --no-remove chromium webkit`。
- 8 個 project 是 Chromium／WebKit × Desktop 1440×900、iPad 橫 1180×820、iPad 直 820×1180、Phone 390×844（`playwright.config.ts`）。
- 加一條流程：在 `e2e/` 複製 `open-play-turn.spec.ts` 成新的 `*.spec.ts`，從 `./fixtures` 匯入 `test`、`expect` 和 `openSong` 等 helper。每個 test 自動擋掉 127.0.0.1 以外的請求。
- 產品本身的問題先記在 `e2e/knownIssues.ts`（依 project 名稱），該 test 會變成預期失敗；修好後它會轉紅，再刪掉那一條。不要為了測試改產品程式。
- 假曲庫加一首只讀的歌：在 `fixtures/make_e2e_library.py` 的 `READ_ONLY_SONGS` 加一個 `FixtureSong`。頁面圖、PDF、MusicXML、measure-map 都在執行時產生，不 commit 任何圖或譜。
- 會寫入（改狀態、刪除）的流程不碰只讀的歌：8 個 project 平行跑、共用同一個服務，所以每個「流程 × project」有自己的 scratch 歌。新流程先把名字加進 `SCRATCH_FLOWS`，test 裡用 `scratchSong(testInfo, "<流程>")` 取歌。
- `e2e/fixtures.ts` 有兩個自動守衛：請求離開 127.0.0.1 就失敗；頁面丟出沒被接住的 JS 錯誤（`pageerror`）就失敗（唯一例外：Windows 版 WebKit 沒有 `AudioContext`）。沒有 YouTube 連結的流程：存連結時伺服器自己會去 youtube.com 查標題（守衛看不到），`youtube-library.json` 又是 8 個 project 共用的單一檔；配對還會載入 `youtube.com/iframe_api`。
