# 行首譜號導引線修正

日期：2026-08-29

## 問題與根因

使用者回報播放導引線會滑過高音譜記號。正式 `build_homr_measure_map` 的合成重現顯示：一個小節仍是四拍，有無 clef 都不改變小節數；但起點都在整行譜表左緣。畫面縮放只等比例縮放同一錯誤位置。

根因是 homr v1 的 staff-box map 把包含譜號的整行寬度，依音符／休止數分給各小節。第一個小節框甚至可能比譜號還窄，因此不能只平移或裁掉第一個框。

## 修改

- 新增 [homrLayout.ts](../workbench/player-spike/portable-src/homrLayout.ts)：先為每行保留譜號及調號／拍號前綴空間，再依原本權重分配剩餘音樂區域；維持行尾、小節數、順序及垂直範圍。
- [songParser.ts](../workbench/player-spike/portable-src/songParser.ts) 記錄各行的調號與明確輸出的拍號，載入既有 homr v1 map 時在記憶體套用。已存的 JSON、MusicXML、PDF 與人工確認狀態不變，不必重新辨識。
- 非 homr map、未知來源、新版 schema 或缺少有效頁面尺寸的資料不套用此轉換。

**精度界線：** 沿用 homr 偵測到的五線譜高度，換算刻譜空間估計前綴寬度；並未新增譜號／音符位置偵測器。這是既有小節估算定位的修正，不是逐音精準對齊，也未解決 homr 裁切座標或辨識錯誤。本次沒有讀取實曲，不能保證所有掃描版式都與合成樣本相同。

## 驗證

[新增回歸測試](../workbench/player-spike/site/tests/homr-layout.test.mjs) 先觀察三項失敗，再修改實作至四項通過，涵蓋第一小節過窄、各行與各頁、調號與拍號、相容性，以及不修改原 map。

瀏覽器使用真正的 `songDataFromMusicXml`、`PracticePlayer`、`PdfScore` 與本機音訊引擎，測試譜以 Leland 字型在本機人工生成。舊 parser 和新 parser 使用同一份 XML、map 與圖片。

| 項目 | 結果（原圖寬 1000 px） |
| --- | --- |
| 譜號實際字型右緣 | 136.88 px |
| 修正前三行第一小節起點 | 全部 100 px，包含譜號區 |
| 修正後：第一行，有兩降號及拍號 | 199.75 px |
| 修正後：第二行，沿用兩降號 | 173.50 px |
| 修正後：下一頁，無升降號、休止起頭 | 152.50 px |

實際按播放後，時間有推進；跳到第三小節會從第二行新起點開始，切換連續模式並跳第五小節會定位到第二頁。整頁及連續模式均檢查。前後音符事件、節拍器事件與完整演奏順序一致，瀏覽器未記錄 error／warn。這不是 iPad 實機或私人實曲驗收。

執行結果：

- `vinext build`：通過，先 build 再跑 rendered-html 測試。
- `node --experimental-vm-modules --test tests/*.test.mjs`：28 項通過。
- `tsc --noEmit`、`eslint`：通過。
- 後端 `python3 -m unittest discover -s . -p 'test_*.py'`：61 項通過。
- 執行環境：Node 24.19.0、Python 3.12.13，未把本機 runtime 路徑寫入程式。

只修改前端來源及新增測試／本文件；保留原有未提交變更。未部署到已安裝 App、未更改已安裝曲庫、未執行實曲 OMR，亦未 commit／push。多小節休止／反覆合併防護及修正版匯回屬後續工作。
