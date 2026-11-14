"""Local OCR (RapidOCR = PaddleOCR models on ONNX Runtime; models ship inside the wheel).

No page content leaves the machine. Output keeps table structure as text: boxes on the same visual
row are joined with three spaces, rows with newlines. OCR drops spaces fairly often, so downstream
comparisons must be whitespace-insensitive (see extraction/ground.py).
"""
from __future__ import annotations

import io
import logging
from statistics import mean, median

import numpy as np
from PIL import Image

log = logging.getLogger("noticeflow.ocr")

MIN_CONFIDENCE = 0.5
_engine = None


def _get_engine():
    global _engine
    if _engine is None:
        from rapidocr_onnxruntime import RapidOCR  # imported lazily: ~1 s, and not needed when OCR is off

        _engine = RapidOCR()
    return _engine


def group_rows(items: list[tuple[float, float, float, str]]) -> str:
    """items: (x_left, y_center, height, text). Boxes whose centres are within 0.6 line-heights share a row."""
    if not items:
        return ""
    line_h = median(h for _, _, h, _ in items) or 1.0
    ordered = sorted(items, key=lambda i: i[1])
    rows: list[list[tuple[float, float, float, str]]] = [[ordered[0]]]
    for it in ordered[1:]:
        if it[1] - mean(c[1] for c in rows[-1]) > 0.6 * line_h:
            rows.append([it])
        else:
            rows[-1].append(it)
    return "\n".join("   ".join(c[3] for c in sorted(r, key=lambda i: i[0])) for r in rows)


def ocr_text(image_bytes: bytes) -> str | None:
    """OCR one page image. Returns None when nothing is readable or OCR fails (never raises)."""
    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            arr = np.asarray(img.convert("RGB"))[:, :, ::-1]  # RapidOCR expects BGR
        result, _ = _get_engine()(arr)
        if not result:
            return None
        items = []
        for box, text, score in result:
            if float(score) < MIN_CONFIDENCE or not str(text).strip():
                continue
            ys = [p[1] for p in box]
            xs = [p[0] for p in box]
            items.append((min(xs), (min(ys) + max(ys)) / 2, max(ys) - min(ys), str(text).strip()))
        return group_rows(items) or None
    except Exception:  # noqa: BLE001 - OCR is an enhancement; a failure must not fail the job
        log.warning("OCR failed for a page; continuing without OCR text")
        return None
