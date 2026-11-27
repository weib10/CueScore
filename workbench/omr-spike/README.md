# Gate 1：OMR Spike

以私人樣本驗證掃描譜辨識、預處理、MusicXML 輸出及人工修正時間。

私人輸入、輸出與日誌須放在被 `.gitignore` 排除的目錄。

## 工具

- `preprocess_pdf.py`：裁白邊、微幅校正、對比與 DPI 正規化。需使用工作區附帶、含 Pillow／NumPy 的 Python。
- `analyze_musicxml.py`：輸出 MusicXML／MXL 的小節、音符、反覆、拍號、調號、速度與多小節休止摘要。
- `validate_alignment.py`：比對主聲部與候選背景的關鍵結構；任一不一致即輸出 `disable`。

正式結論見 `../../docs/gate1-omr-report.md`。
