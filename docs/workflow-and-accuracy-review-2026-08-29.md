# Claude 討論：流程優化與辨識精準度

日期：2026-08-29

## 討論結論

**先讓辨識結果不在後處理中遺失、讓人工修訂確實回到播放器，再量測與改善引擎。** 本次是討論與查核，不是功能實作；沒有提高辨識率的實測結論。

Codex 使用本機 Claude Code 2.1.247 完成兩輪文字討論。Claude 只收到挑選過的程式碼與去除曲名的歷史摘要；執行時停用工具、MCP、自訂 hooks／plugins 與 session persistence，沒有給它私人樂譜或曲庫。Codex 另查閱官方資料、目前工作樹，並執行下述兩個合成案例。Claude 的意見不等同測試證據。

### 現在的流程

```mermaid
flowchart LR
    A[選 PDF 與分譜頁碼] --> B[本機渲染 PNG]
    B --> C[homr 逐頁辨識]
    C --> D[合併 XML 與估算小節位置]
    D --> E[review 草稿試聽]
    E --> F[Mac 開啟 MuseScore 修正]
    F -. 缺少明確回匯步驟 .-> E
    E --> G[人工按確認]
    G --> H[confirmed 練習]
```

現行已有分譜頁碼選擇、進度、取消、失敗重試，以及有工作進行時每 2.5 秒輪詢；不必重做。總譜是另行人工匯入 MusicXML，YouTube 保持獨立操作，不納入自動辨識或自動對齊。

### 建議第一批

| 次序 | 改善 | 為什麼先做 | 驗收方式 |
| --- | --- | --- | --- |
| 1 | 保護後處理的音樂結構 | 已重現多小節休止被折入相鄰小節，以及短小節合併丟反覆記號。 | 合成案例保留休止小節、反覆／結尾及弱起語意；不增加猜測性修復，留下跳過原因。 |
| 2 | 明確匯回修正版，確認綁定內容版本 | 開啟 MuseScore 不代表播放器讀到修正；目前 confirmed 未綁 XML hash。 | 匯回後建立新 revision、保留舊版、驗證後原子替換並回到 review；播放的是新 revision。內容變更不能沿用舊確認。舊 PDF 對應須重新驗證，無法證明有效就標 stale 並停止精細定位。 |
| 3 | 先呈現確定的處理狀態，再做校對清單 | 目前 map 失敗會靜默 fallback；使用者不知道哪些結果可靠。 | 明確區分「已建立／估算／失效／失敗」；校對列出拍號、速度、反覆、休止與頁間接續。沒有警示不代表正確。 |
| 同步 | 建立少量人工正確樣本與合成回歸基準 | 不先量測，就無法判斷後續修改是變好或變差。 | 先保存能重現問題的合成案例；再擴成 8–12 頁的本機 pilot，分開量音符、結構、定位與主動修譜時間，不外推整體準確率。 |

修譜流程建議定為：**MuseScore 修正 → 匯出 MusicXML → 播放器「匯回修正版」→ 檢查變更與試聽 → 人工確認。** MuseScore 的一般儲存與 MusicXML 匯出是不同操作；現行「儲存後再試聽」提示不夠完整。[MuseScore 官方匯出操作](https://handbook.musescore.org/en_gb/file-management/file-export)、[MusicXML 工作流程](https://handbook.musescore.org/file-management/working-with-musicxml-files)

之後也可讓已有可靠 Clarinet 3 MusicXML 的人直接匯入，省去 OMR；仍先進 review，並檢查是否同版本、記譜音／實音以及原 PDF 的小節對應。缺少 `<transpose>` 本身不能判定檔案錯誤，不能直接拒收。

### 第二批與後續研究

| 方向 | 建議範圍與限制 |
| --- | --- |
| 選頁與辨識效率 | 加選頁縮圖，在辨識前確認分部。先量渲染、模型啟動、推論與合併耗時，再考慮全域單 worker 排隊、版本化頁面快取、僅重試失敗頁；不要先增加並行或宣稱常駐模型必然較快。 |
| PDF 定位 | 研究實測小節線位置與人工校正。數量相符不代表位置正確；要檢查幾何與裁切／縮放的反向轉換。定位不可靠時保留原 PDF 閱讀，明示估算或降為行定位。 |
| 總譜對齊 | 匯入時先選明確的 Clarinet 3 軌，正規化拍數、弱起、多小節休止及反覆展開後比對；不以時間縮放掩蓋錯位。不可靠時停用背景、保留主聲部試聽的政策與人工覆核入口需一起定義。若混音是日常主要用途，此項提前。 |
| 輸入變體 | 固定 homr 與樣本，一次比較一個渲染／裁切／去歪參數；新結果存為候選草稿，保留人工修正版。先證實收益，再做局部重辨識 UI。 |

不建議現階段先訓練模型、換引擎、全域強化二值化，或自建完整製譜編輯器；也不增加雲端辨識、自動總譜 OMR 或自動 confirmed。

## 本次實際驗證與限制

Codex 只從 `server.py` 擷取相關純函式，以 Python AST 載入，不 import／啟動 server，不碰 runtime library。XML 全部人工合成，暫存於 Git 外。

| 合成輸入 | 目前實際結果 | 證明範圍 |
| --- | --- | --- |
| 一個只有 `multiple-rest=4`、沒有 note 的小節，後接正常音符小節 | `coalesce_nonmusical_measures` 把 2 個小節變成 1 個，休止標記移到有音符的小節。 | 無 note 不足以判定該小節沒有音樂語意。尚未測量實曲發生率或完整播放損失。 |
| 4/4 下，一個 `implicit=yes` 的 1 拍小節，後接 3 拍且帶 backward repeat 的小節 | `repair_split_measures` 把 2 個小節變成 1 個；repeat 元素由 1 個變成 0 個。 | 「時值恰好相加一小節」仍可能丟失結構資訊；不是證明所有合併都錯。 |

相關實作：[後處理與合併](../workbench/player-spike/backend/server.py#L1339)、[homr 現有合成測試](../workbench/player-spike/backend/test_homr_omr.py)。這兩個探測不是完整測試套件，也沒有驗證任何修正，因為本次沒有改程式。

## 精準度要怎麼量

歷史 Gate 1 有三個樣本各一頁的 homr 實測與人工結構觀察，**不是只有檔案可開啟的測試**；但沒有逐音 ground truth，不能據此宣稱「目前準確率幾 %」。當時的預處理 A/B 是在 Audiveris 上做，不能直接推論 homr 的增益。

以相同樣本分三個階段比較：**原始 homr XML → 本專案後處理 XML → 播放器最終聲音事件／演奏順序**。每一階段對人工正確版本評分，才能知道問題出在引擎、修復或播放器。

| 指標 | 計量方式 |
| --- | --- |
| 音高與時值 | 正規化拍位、時值、休止、tie 及移調後，報正確／漏音／多音和時值錯誤；音符層可做序列對齊，但保留 insert/delete 計數。 |
| 樂曲結構 | 分列小節增刪、拍號事件、反覆／結尾／跳段、多小節休止；另比對完整展開順序與總拍數，不能用對齊演算法把缺段藏掉。 |
| PDF 定位 | 人工標註頁／行／小節範圍，另量點擊命中及邊界偏差；多小節休止允許一個矩形對應多個播放小節。 |
| 實用成本 | 主動校對／定位／修譜分鐘每頁，另記處理等待時間。review 到 confirmed 的經過時間包含離席，不能代替主動時間。 |
| 警示品質與失敗 | 記錄誤報、漏報、拒絕／失敗樣本；不能只統計成功頁。警示數、版本差異量都不是正確率。 |

合成回歸樣本可留在測試；實曲、標註、原始 OMR、修訂檔與日誌全部留在 Git 外。記錄輸入／runtime／模型 hash、渲染參數與修復版本；調參頁和保留評測頁分開。8–12 頁只是 pilot；「每 10 頁人工修正不超過 5 分鐘」仍是未達成的歷史產品目標，不是本次承諾。

## 與 Claude 的共識及未採納處

第一輪 Claude 支持修正版回匯、內容版本、校對警示與小型基準；並提出縮圖和小節線定位。Codex 帶回官方詞彙限制與上述合成結果，第二輪 Claude 同意把保守防護排在警示 UI 之前。

經覆核，Claude 撤回或修正了「confirmed 沒有語意」、「跨頁完全是整合問題」、以無反覆／16/16／換拍直接判錯、只靠小節線數量驗定位、把現有 `verify_score_alignment.py` 說成已驗拍號，以及未實測的人工耗時估計。

Codex 對第二輪仍保留以下判斷，沒有照單採用：

- **不因缺 `<transpose>` 就拒收**；目前 homr 本就可能不寫。應要求來源音高約定與試聽，保留本專案明確的 B♭ 記譜規則。
- **不直接刪舊 `.omr` 相容路徑**；對新 homr map 無助，不代表舊曲庫無用途，延續既有 review 的待決事項。
- **不一律禁止非 4/4**；需按狀態來源與特定結構保守處理，不能把合法拍號本身當錯誤。
- Claude 把完整 pilot 放到第二批；Codex 建議第一批就開始少量標註與回歸，完整 pilot 再擴充，避免警示與修復缺少量尺。
- 現有總譜檢查只能研究復用：[verify_score_alignment.py](../workbench/player-spike/backend/verify_score_alignment.py) 主要查數量、號碼與 map；[validate_alignment.py](../workbench/omr-spike/validate_alignment.py) 才比較拍號／反覆／結尾／多小節休止。兩者都不是可直接接入的完整驗收器。

實作前需確認的使用方式：由誰負責 MuseScore 校對、是否採「匯出 MusicXML 再回匯」；以及人工精校樣本由誰建立。這不阻止先規劃合成回歸與已證實的防護缺口。

## 上游事實查核

### 範圍與證據

本節查閱公開原始碼、官方規格及本庫程式；**沒有重新辨識實際樂譜、讀取私人曲庫或辨識日誌，也沒有產生新的實曲精準度數字**。既有 [Gate 1 報告](gate1-omr-report.md) 是有限樣本的歷史觀察，不能當成逐音標註的完整準確率評測。

專案 [requirements lock](../workbench/player-spike/homr-requirements.lock#L9) 固定 `homr==0.7.0`。查核對象為官方 `v0.7.0` tag，commit **`8b5dcf7d7bdd1a47911dc0c661c573b957271eab`**；PyPI 標示發布日 2026-06-26。本次未檢查已安裝 runtime，因此不宣稱其位元內容與 tag 完全相同，也沒有證據支持「換新版就會更準」。[官方發布](https://github.com/liebharc/homr/releases/tag/v0.7.0)、[PyPI 0.7.0](https://pypi.org/project/homr/0.7.0/)

### 1. 換拍號有詞彙層級的限制

上游詞彙只保存 `timeSignature/分母`，沒有分子；匯出時用該頁該聲部小節時值的中位數推回拍數，相同分母的拍號 token 還會被去重。因此 **4/4 → 3/4 → 2/4 的差異無法完整保存在這個 token 表示法中**。這不只是偶發影像誤讀；僅修本專案的 XML 合併或提高 DPI，不能補回不存在的分子資訊。[官方詞彙說明](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/Vocabulary.md#L22)、[詞彙與去重](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/transformer/vocabulary.py#L453)、[拍號匯出](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/music_xml_generator.py#L444)

可行方向是先提供人工拍號事件與異常小節清單；獨立拍號偵測或修改上游詞彙／訓練模型是後續研究，不應假設現有模型已能輸出完整換拍。[MusicXML 拍號規格](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/time/) 支援完整分子、分母及複合拍號，限制不在檔案格式。

### 2. 速度、反覆與休止要分開判斷

| 項目 | 上游事實 | 對專案的意義 |
| --- | --- | --- |
| 速度 | CLI 有人工指定 `--output-metronome`／`--output-tempo`；匯出函式以傳入參數寫速度，不是從譜面辨識。沒有 `metronome` 參數便不建立速度 direction。 | 應說「目前自動流程沒有辨識速度」，而非 homr 完全無法寫速度。預設 BPM 與人工設定必須標清來源；全曲單一 BPM 也不能代表原譜的所有換速。 |
| 反覆、第一／第二結尾 | 已有 repeat／volta token 及 MusicXML 匯出；volta 的編號按相鄰結尾推定。`daCapo`、`daSegno`、`segno`、`coda` 未列入啟用的 rhythm 詞彙。 | 不能把實測漏讀說成完全不支援；反覆方向、結尾次數與跳段仍需逐項核對。 |
| 多小節休止 | 詞彙列出 `rest_2m` 到 `rest_10m`；此輸出分支建立 `measure-style/multiple-rest`，本身不建立休止 note 或完整的逐小節時間事件。 | 與本專案「沒有 note 就是結構幽靈小節」的假設衝突；不能把這種小節當作無音樂意義的空白折入相鄰小節。 |

來源：[CLI 參數](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/main.py#L374)、[速度／休止／反覆匯出](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/music_xml_generator.py#L140)、[反覆及休止詞彙](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/transformer/vocabulary.py#L37)。

本專案 [coalesce_nonmusical_measures](../workbench/player-spike/backend/server.py#L1386) 以 note 存否判斷可合併性；[repair_split_measures](../workbench/player-spike/backend/server.py#L1429) 雖要求兩段恰滿一小節，但這不是完整的音樂語意證明。遇到多小節休止、弱起、反覆／結尾邊界、拍號或 divisions 變更，應保留原始草稿並警示，不增加猜測性修復。MusicXML 分別定義了[多小節休止數](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/multiple-rest/)、[反覆方向](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/repeat/)、[結尾播放次數](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/ending/)；這些都不是可任意丟棄的版面標記。

### 3. 連音與移調：上游缺漏不等於播放器目前必然出錯

- **延音線**：上游 `tieStart`／`tieStop` 寫入 `notations/tied`；查核的匯出路徑未見對應 `note/tie`。MusicXML 的 `tie` 表示聲音延續、`tied` 表示譜面記號，因此有跨軟體互通風險。但 CueScore [現有 parser 已同讀兩者](../workbench/player-spike/portable-src/songParser.ts#L374)，不能據此斷言目前播放器一定會重奏延音。[上游輸出](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/music_xml_generator.py#L553)、[官方 tie／tied 定義](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/tie/)
- **移調**：上游單譜表聲部預設命名為 `Voice`，不代表辨識出 B♭ 單簧管；查核的 generator 未見 `transpose` 輸出。本專案 [parser](../workbench/player-spike/portable-src/songParser.ts#L278) 已有 forced transpose 與 XML transpose 的優先規則。人工匯回時仍須區分記譜音與實音，不能僅以「Clarinet」檔名推斷。[上游聲部 metadata](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/music_xml_generator.py#L278)、[MusicXML transpose](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/transpose/)

### 4. 跨頁接續須分清整合與資訊遺失

上游對每條譜表重新以起始 token 推論，再串接符號；CLI 每張圖片各自輸出完整 XML。共用模型實例不等於模型保留前頁音樂上下文。本專案 [merge_homr_pages](../workbench/player-spike/backend/server.py#L1476) 處理連續編號與換頁，但無法重建模型遺漏的拍號、調號或反覆資訊。[譜表解析](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/staff_parsing.py#L259)、[每次推論起始 token](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/transformer/staff2score.py#L30)

接續驗證應包含頁首未重印拍號、換頁時 divisions 改變、跨頁延音與反覆。時值比較須換算成共同單位；多聲部還須理解 backup／forward，不能只把所有非和弦 note 的 duration 相加。[MusicXML divisions](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/divisions/)、[backup](https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/backup/)

### 5. 提高 DPI 與小節定位都需要獨立驗證

目前 [renderPages](../workbench/player-spike/backend/render_pdf.swift#L464) 限寬 1800 px、倍率不超過 3；這不是固定 300 DPI。上游還會自動裁頁、縮放到 1920 px、做 CLAHE，之後校正譜表扭曲並送入 1280 × 256 的模型畫布。因此提高 PDF 輸出解析度可能影響取樣，但最後仍有縮放瓶頸，**不能保證一律更準**；低解析掃描放大也不等於補回原始細節。[上游前處理](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/main.py#L106)、[1920 px 縮放](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/resize.py#L7)、[模型尺寸](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/transformer/configs.py#L85)

`--write-staff-positions` 只輸出譜表矩形；目前 [measure map](../workbench/player-spike/backend/server.py#L1538) 再依音符／休止事件數分配每小節寬度，並非讀到真實小節線。播放游標偏位應與音高／節奏誤讀分開計量。若日後使用上游 attention 座標，也只能視為估計；上游明確說明其不精確。另外 autocrop 真正裁切時，座標是相對裁切後圖像，疊回原圖需保留反向轉換；本次未測出實曲是否觸發此情況。[譜表座標輸出](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/staff_position_save_load.py#L16)、[attention 座標限制](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/transformer/vocabulary.py#L268)、[autocrop](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/autocrop.py#L7)

### 6. 目前沒有可直接呈現的「正確率信心值」

上游 decoder 各分支取 argmax，回傳符號與 attention 座標；此路徑沒有提供經校準的逐音正確機率。XML 可開啟、時值加總正確或沒有警告，都不能直接換算成「辨識信心 95%」。先呈現有原因可核對的結構警示；若未來取 logits 作信心排序，還需要用人工標註的保留集校準。[decoder](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/homr/transformer/decoder_inference.py#L118)

上游內部 benchmark 使用 token 正規化編輯距離 OMR-NED，另列 rhythm、pitch、accidental 等分項，並提醒 parser 偏差與成功輸出涵蓋率問題。它不是「正確音符百分比」，也不是本專案單簧管掃描的實測值；不能以 `100 − NED` 宣稱本產品準確率。[官方 benchmark 定義與限制](https://github.com/liebharc/homr/blob/8b5dcf7d7bdd1a47911dc0c661c573b957271eab/Benchmark.md)

## 可驗證的研究建議

以下是待執行的比較設計，不是本次已達成的改善效果。

1. **先隔離整合錯誤。** 在既有 [homr 測試](../workbench/player-spike/backend/test_homr_omr.py) 與 parser 測試中補合成案例：多小節休止、弱起搭配反覆、同分母換拍、跨頁 divisions、tie 與 tied、記譜音／實音。驗收應比對總播放拍數、展開後小節順序、聲音事件，不能只驗 XML 可解析。
2. **建立兩層基準。** 可公開的合成樣本供回歸測試；使用者授權的實曲人工標註留在 Git 外、本機執行。每次記錄輸入與模型 hash、runtime 版本、渲染參數；保留未經修復的頁面 XML，另記修復差異與人工修訂，才能判斷錯誤來自模型、匯出或後處理。
3. **以修譜負擔評估。** 分列音高＋起音＋時值錯誤、小節增刪、換拍／反覆／多小節休止漏誤、座標偏差、未完成辨識比例及人工分鐘／頁。原有「約 10 頁修正不超過 5 分鐘」可保留為產品門檻，但須用同一批保留樣本量測。
4. **影像 A/B 一次只改一項。** 固定模型，比較現行渲染、較高取樣、必要時的局部裁切；分開測原生向量 PDF、低解析掃描與傾斜照片。核對小節／符號是否被裁掉，以及處理後座標是否可回到原圖。已有 Gate 1 預處理未穩定改善的紀錄，不宜全域預設銳化或二值化。
5. **重新辨識保留選擇權。** 新結果存成新的未確認草稿；避免覆蓋人工修訂。先用結構差異與分項指標比較，再由人決定採用。任何 OMR 自動輸出仍最高只到 `review`，不得因評分較高自動升成 `confirmed`。

## 本次工作邊界

本次只新增此討論文件；保留原有未提交變更。沒有修改播放器、後端、來源 PDF、曲庫或部署，也沒有 commit／push。兩輪 Claude 均成功回覆；合成探測結果、文件本機連結與行號範圍檢查、`git diff --check` 已檢查。沒有跑全套建置／測試、MuseScore 實機回存或實曲 OMR，因為此次未實作程式變更。
