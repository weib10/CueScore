#!/usr/bin/env python3
"""Build numbered contact sheets from rendered PDF page thumbnails."""

from __future__ import annotations

import argparse
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("input_dir", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--columns", type=int, default=8)
    parser.add_argument("--cell-width", type=int, default=220)
    parser.add_argument("--label-height", type=int, default=28)
    args = parser.parse_args()

    pages = sorted(
        path
        for path in args.input_dir.iterdir()
        if path.suffix.lower() in {".png", ".jpg", ".jpeg"}
    )
    if not pages:
        raise SystemExit(f"No page images found in {args.input_dir}")

    with Image.open(pages[0]) as first:
        ratio = first.height / first.width
    cell_height = round(args.cell_width * ratio)
    rows = math.ceil(len(pages) / args.columns)
    sheet = Image.new(
        "RGB",
        (args.columns * args.cell_width, rows * (cell_height + args.label_height)),
        "white",
    )
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.load_default(size=18)

    for index, page_path in enumerate(pages):
        row, column = divmod(index, args.columns)
        x = column * args.cell_width
        y = row * (cell_height + args.label_height)
        with Image.open(page_path) as page:
            page = page.convert("RGB")
            page.thumbnail((args.cell_width, cell_height))
            paste_x = x + (args.cell_width - page.width) // 2
            paste_y = y + args.label_height + (cell_height - page.height) // 2
            sheet.paste(page, (paste_x, paste_y))
        draw.text((x + 6, y + 4), f"{index + 1}", fill="black", font=font)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(args.output, quality=90)


if __name__ == "__main__":
    main()
