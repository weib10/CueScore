#!/usr/bin/env python3
"""Build the one-page Traditional Chinese guide for the practice room."""

from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle


ROOT = Path(__file__).resolve().parents[3]
OUTPUT = ROOT / "output" / "pdf" / "單簧管練習室-使用說明.pdf"
FONT = "/System/Library/Fonts/STHeiti Light.ttc"

TEAL = colors.HexColor("#157F80")
INK = colors.HexColor("#18343D")
MUTED = colors.HexColor("#617478")
MINT = colors.HexColor("#EAF5F1")
SAND = colors.HexColor("#F5F1E7")
LINE = colors.HexColor("#D6E0DC")
PAPER = colors.HexColor("#FFFEFB")


def step(number: str, title: str, body: str, styles: dict[str, ParagraphStyle]) -> Table:
    badge = Table([[Paragraph(f"<b>{number}</b>", styles["badge"]) ]], colWidths=[9 * mm], rowHeights=[9 * mm])
    badge.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), TEAL),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("BOX", (0, 0), (-1, -1), 0, TEAL),
    ]))
    copy = [Paragraph(f"<b>{title}</b>", styles["step_title"]), Paragraph(body, styles["body"])]
    table = Table([[badge, copy]], colWidths=[13 * mm, 154 * mm], hAlign="LEFT")
    table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#F8FAF7")),
        ("BOX", (0, 0), (-1, -1), 0.7, LINE),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 3 * mm),
        ("RIGHTPADDING", (0, 0), (-1, -1), 3 * mm),
        ("TOPPADDING", (0, 0), (-1, -1), 3 * mm),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3 * mm),
    ]))
    return table


def build() -> None:
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    pdfmetrics.registerFont(TTFont("Heiti", FONT))
    pdfmetrics.registerFont(TTFont("HeitiBold", "/System/Library/Fonts/STHeiti Medium.ttc"))

    styles = {
        "kicker": ParagraphStyle("kicker", fontName="HeitiBold", fontSize=8.5, leading=11, textColor=TEAL, alignment=TA_CENTER, spaceAfter=2 * mm),
        "title": ParagraphStyle("title", fontName="HeitiBold", fontSize=23, leading=28, textColor=INK, alignment=TA_CENTER, spaceAfter=2 * mm),
        "subtitle": ParagraphStyle("subtitle", fontName="Heiti", fontSize=10.5, leading=15, textColor=MUTED, alignment=TA_CENTER, spaceAfter=5 * mm),
        "badge": ParagraphStyle("badge", fontName="HeitiBold", fontSize=12, leading=14, textColor=colors.white, alignment=TA_CENTER),
        "step_title": ParagraphStyle("step_title", fontName="HeitiBold", fontSize=12, leading=16, textColor=INK, spaceAfter=1.2 * mm),
        "body": ParagraphStyle("body", fontName="Heiti", fontSize=10.2, leading=15.2, textColor=MUTED),
        "section": ParagraphStyle("section", fontName="HeitiBold", fontSize=11.5, leading=15, textColor=INK, spaceAfter=1.2 * mm),
        "small": ParagraphStyle("small", fontName="Heiti", fontSize=9.3, leading=13.8, textColor=MUTED),
        "footer": ParagraphStyle("footer", fontName="Heiti", fontSize=8.3, leading=11.5, textColor=MUTED, alignment=TA_CENTER),
    }

    doc = SimpleDocTemplate(
        str(OUTPUT), pagesize=A4, rightMargin=17 * mm, leftMargin=17 * mm,
        topMargin=13 * mm, bottomMargin=12 * mm, title="單簧管練習室 - 使用說明",
        author="單簧管練習室",
    )

    story = [
        Paragraph("CLARINET PRACTICE ROOM", styles["kicker"]),
        Paragraph("單簧管練習室 - 使用說明", styles["title"]),
        Paragraph("Mac 負責儲存與辨識，iPad 可看譜、選 YouTube 與播放。樂譜只留在家裡這台 Mac。", styles["subtitle"]),
        step("1", "在 Mac 開啟", "到「應用程式」點 <b>單簧管練習室</b>。Safari 會自動顯示曲庫；使用期間 Mac 不要關機或睡眠。", styles),
        Spacer(1, 2.2 * mm),
        step("2", "在 iPad 開啟", "iPad 與 Mac 連同一個 Wi-Fi，在 Safari 輸入 Mac 啟動畫面顯示的 <b>iPad 網址</b>。第一次需輸入 Mac 曲庫右上角的六位數配對碼。", styles),
        Spacer(1, 2.2 * mm),
        step("3", "搜尋並選 YouTube 影片", "開啟一首譜，在上方輸入影片名稱搜尋，再從清單選擇。<b>選影片只會載入，不會自動播放</b>，所以不會突然跳到別首。", styles),
        Spacer(1, 2.2 * mm),
        step("4", "YouTube 與樂譜分開控制", "YouTube 和樂譜各有自己的<b>播放鍵、時間軸與速度</b>。可只播一邊，也可先播 YouTube 再播樂譜（或反過來），兩邊會同時繼續。", styles),
        Spacer(1, 2.2 * mm),
        step("5", "加入總譜同時播放", "在曲目右邊的「<b>⋯</b>」選單點「<b>加入總譜</b>」，匯入同版本 MusicXML（<b>.musicxml、.xml 或 .mxl</b>）。若畫面詢問 Clarinet 3 在哪一軌，請從清單選擇；開啟練習後即可和其他聲部同播。", styles),
        Spacer(1, 4 * mm),
    ]

    left_box = [
        Paragraph("樂譜格式", styles["section"]),
        Paragraph("• 畫面顯示：Clarinet 3 原始 PDF<br/>• 音符播放：辨識後的 MusicXML<br/>• 總譜同播：.musicxml、.xml 或 .mxl<br/>• 總譜 PDF 不會自動辨識", styles["small"]),
    ]
    right_box = [
        Paragraph("看不到或沒有聲音？", styles["section"]),
        Paragraph("• 先確認 Mac 的播放器仍開著<br/>• iPad 與 Mac 要在同一個 Wi-Fi<br/>• Safari 第一次一定要親手按播放<br/>• 沒聲音時可直接按內嵌 YouTube 播放鍵", styles["small"]),
    ]
    info = Table([[left_box, right_box]], colWidths=[83 * mm, 83 * mm], hAlign="CENTER")
    info.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (0, 0), MINT),
        ("BACKGROUND", (1, 0), (1, 0), SAND),
        ("BOX", (0, 0), (-1, -1), 0.5, LINE),
        ("INNERGRID", (0, 0), (-1, -1), 0.5, LINE),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 4 * mm),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4 * mm),
        ("TOPPADDING", (0, 0), (-1, -1), 3.5 * mm),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.5 * mm),
    ]))
    story.extend([
        KeepTogether(info),
        Spacer(1, 3.5 * mm),
        Paragraph("怎麼關閉：在 Mac 曲庫右上角點「關閉」，或到應用程式點「關閉單簧管練習室」。只關 Safari 不會停止背景服務。", styles["footer"]),
        Spacer(1, 1.2 * mm),
        Paragraph("樂譜不會上傳 YouTube · YouTube 不會自動配對樂譜 · 同一台 Mac 的帳號可共用私人曲庫", styles["footer"]),
    ])

    doc.build(story, onFirstPage=lambda canvas, _: (
        canvas.saveState(),
        canvas.setFillColor(PAPER),
        canvas.rect(0, 0, A4[0], A4[1], fill=1, stroke=0),
        canvas.restoreState(),
    ))


if __name__ == "__main__":
    build()
