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
