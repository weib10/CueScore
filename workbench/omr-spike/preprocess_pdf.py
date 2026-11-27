#!/usr/bin/env python3
"""Prepare scanned score PDFs for OMR using only local, free tooling.

The script renders at a controlled DPI, crops excess white margin, estimates a
small deskew angle from horizontal projection strength, applies conservative
contrast normalization, and writes a multipage grayscale PDF.
"""

from __future__ import annotations

import argparse
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageEnhance, ImageOps


def projection_score(image: Image.Image, angle: float) -> float:
    preview = image.copy()
    preview.thumbnail((900, 1200))
    rotated = preview.rotate(angle, resample=Image.Resampling.BILINEAR, fillcolor=255)
    ink = np.asarray(rotated, dtype=np.uint8) < 190
    row_counts = ink.sum(axis=1, dtype=np.int64)
    return float(np.var(row_counts))


def best_deskew_angle(image: Image.Image) -> float:
    candidates = np.arange(-1.0, 1.01, 0.1)
    scores = [(projection_score(image, float(angle)), float(angle)) for angle in candidates]
    return max(scores)[1]


def crop_content(image: Image.Image, margin: int) -> Image.Image:
    array = np.asarray(image, dtype=np.uint8)
    ys, xs = np.where(array < 245)
    if len(xs) == 0:
        return image
    left = max(0, int(xs.min()) - margin)
    top = max(0, int(ys.min()) - margin)
    right = min(image.width, int(xs.max()) + margin + 1)
    bottom = min(image.height, int(ys.max()) + margin + 1)
    return image.crop((left, top, right, bottom))


def process_page(path: Path, margin: int) -> tuple[Image.Image, float]:
    image = Image.open(path).convert("L")
    image = crop_content(image, margin)
    angle = best_deskew_angle(image)
    if abs(angle) >= 0.05:
        image = image.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=255)
        image = crop_content(image, margin)
    image = ImageOps.autocontrast(image, cutoff=(0.2, 0.2))
    image = ImageEnhance.Contrast(image).enhance(1.08)
    return image, angle


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("input_pdf", type=Path)
    parser.add_argument("output_pdf", type=Path)
    parser.add_argument("--dpi", type=int, default=300)
    parser.add_argument("--margin", type=int, default=45)
    args = parser.parse_args()

    args.output_pdf.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="omr-preprocess-") as temp_dir:
        prefix = Path(temp_dir) / "page"
        subprocess.run(
            ["pdftoppm", "-gray", "-png", "-r", str(args.dpi), str(args.input_pdf), str(prefix)],
            check=True,
        )
        rendered = sorted(Path(temp_dir).glob("page-*.png"))
        if not rendered:
            raise RuntimeError("PDF rendering produced no pages")

        pages = []
        angles = []
        for page in rendered:
            processed, angle = process_page(page, args.margin)
            pages.append(processed)
            angles.append(angle)

        pages[0].save(
            args.output_pdf,
            "PDF",
            save_all=True,
            append_images=pages[1:],
            resolution=float(args.dpi),
        )

    angle_list = ", ".join(f"{angle:+.1f}°" for angle in angles)
    print(f"wrote {args.output_pdf} ({len(pages)} page(s); deskew {angle_list})")


if __name__ == "__main__":
    main()
