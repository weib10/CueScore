# 移植到行動裝置：讓 iPad 能獨立運行

## 背景

目前 iPad 是 Mac 的 thin client：Mac 開著 `server.py`，iPad 用 Safari 連進去。
Mac 關機或不在同一個 Wi-Fi，iPad 就完全不能練。

目標是讓「每天練習」這件事不依賴 Mac。辨識（OMR）是一首曲子做一次的事，
練習是每天的事，只有後者需要獨立。

## 現況拆解

### 已經完全在 iPad 上跑（不需要搬）

播放這一側本來就是 client-side，Mac 只是檔案伺服器：

- 樂譜顯示：PNG 頁面 + 點小節熱區（`site/app/PdfScore.tsx:24`），pdf.js 是備援路徑
- 音訊：Web Audio + wav sample banks，瀏覽器內合成（`site/app/audioEngine.ts:146`）
- MusicXML 解析、播放順序、小節對位：TS（`portable-src/songParser.ts`、`portable-src/playbackOrder.ts`）
- 變速、A–B 循環、分軌音量、YouTube：都不經過 Mac
- 與 server 的互動只有 `/api/songs` 拿 manifest，之後全是抓靜態檔（`portable-src/LibraryApp.tsx:88`）

### 綁在 Mac 的部分

| 元件 | 大小 / 位置 | 可攜性 |
| --- | --- | --- |
| homr 辨識 runtime | 458 MB，`homr-runtime/`（模型 122 MB：encoder 50M / decoder 45M / segnet 27M） | 難 |
| `backend/render_pdf.swift` | AppKit + PDFKit，PDF→PNG | 易（pdf.js 或 iOS PDFKit） |
| server.py 整譜邏輯 | measure map 抽取、跨頁合併、拆錯小節修復、背景聲部選擇，約 1000+ 行 Python XML 處理 | 中（可移植成 TS） |
| 配對 / Tailscale 驗證 / YouTube oembed | `backend/server.py` | 獨立版不需要 |

參考量體：曲庫 105 MB、前端靜態檔 23 MB。

## 候選路線

### A. PWA 離線版（播放專用）— 建議先做

曲庫檔案存進 OPFS/IndexedDB，加 Service Worker，iPad 同步一次之後 Mac 關機也能練。
辨識仍在 Mac 做，iPad 只收成品。主要工作是換掉 fetch 層 + 一個同步流程。

### B. 原生 iOS App，完整獨立

好消息：homr 0.7.0 已經沒有 PyTorch，是 **onnxruntime + opencv + rapidocr**
（見 `homr-requirements.lock`），ONNX Runtime 有 iOS build 和 CoreML EP，模型可以直接跑。
PDF→PNG 用 iOS PDFKit 也是小事。

真正的成本是 homr 的前後處理（五線譜切割、dewarp、system 組裝、rapidocr 文字辨識）
都是 Python + opencv，要重寫；再加上那 1000+ 行 XML 邏輯移植。

**這條路撞到 ADR 0001**：`不採用…Apple 開發者年費方案`
（`docs/decisions/0001-local-first-zero-cost.md`）。要長期裝在 iPad 上需要 $99/年，
免費 provisioning 每 7 天要重簽。走這條要先改 ADR。

### C. A 的延伸

在 A 的基礎上，把 PDF 轉頁改成瀏覽器內 pdf.js 光柵化，並支援 iPad 直接匯入現成 MusicXML。
這樣 iPad 能獨立處理「已有 MusicXML 的曲子」，只有掃描辨識要回 Mac。

## 建議

走 **A**，需要時再延伸到 **C**。保住 local-first 與零費用，也符合實際使用情境。

## 待辦（走 A）

- [ ] 抽出資料存取層，讓 `LibraryApp` 不直接 `fetch` server 路徑
- [ ] Service Worker + PWA manifest
- [ ] OPFS/IndexedDB 曲庫存放，含配額不足的處理
- [ ] Mac → iPad 同步流程（新增、更新、刪除）
- [ ] 離線時 UI 降級：匯入、辨識、YouTube 需要連線，要說清楚而不是卡住
- [ ] iPad 實機驗收：沿用 `docs/ipad-test-checklist.md`，加一輪飛航模式

## 已知的坑

- **iOS Safari 對非「加到主畫面」的網站有 7 天 script-writable storage 清除策略**，
  所以 A 必須以 PWA 安裝形式使用，不能只留 Safari 分頁。這點要寫進使用說明。
- 曲庫持續成長後的 iPad 配額。
- 同步要不要雙向？iPad 上的「使用者已確認」狀態是否回寫 Mac。
- 走 C 的話，pdf.js 在 iPad 上光柵化大張掃描頁的記憶體表現未驗證。
