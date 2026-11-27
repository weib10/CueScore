# 參考測試環境

目前的正式環境是 Windows：一台 Windows PC 跑服務，另一台 Windows 開發機負責修改、測試與建置。全程不需要 Apple 工具。
2026-10 以前的版本在 Apple Silicon Mac 上執行（macOS PDFKit／AppKit 後端）；`docs/` 裡較早的報告保留當時的敘述，僅供參考。

## 建置與測試工具

- Windows 10／11
- Python 3.12（測試只需要 pypdfium2 5.14.0 與 Pillow）
- Node.js 22.13 以上、pnpm 10.17.1
- homr 0.7.0（ONNX 模型在本機執行；可用 `homr-select.json` 改用另外安裝的版本）
- PDF.js 6.2.108（worker 隨應用分發，不使用 CDN）
- MuseScore 4（選用的人工修譜工具）

## 實機驗收範圍

- Windows PC 上的本機瀏覽器
- 同一個私人區網，或經 Tailscale 直連的 iPad Safari
- PDF 與 OMR 輸出只保留在服務 PC，YouTube 內嵌播放需要網路

具體機型、個人帳號、可用磁碟空間與主機名不屬於專案規格，不記錄在版本庫。
