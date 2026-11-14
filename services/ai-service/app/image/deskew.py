"""Skew estimation and correction for photographed/scanned pages (plan §10 step 4).

Projection-profile method: when text lines and table rules are horizontal, the per-row ink counts
are "peaky" (high variance). Try small rotations and keep the one that maximises that variance.
Rows slanted by a few degrees made the vision model attach the wrong branch to rows in live testing.
"""
from __future__ import annotations

import numpy as np
from PIL import Image

MAX_ANGLE = 10.0
STEP = 0.5
MIN_ANGLE = 0.75          # smaller skews are not worth a resample
MIN_IMPROVEMENT = 1.08    # the best angle must beat "no rotation" by 8%, otherwise leave the page alone
WORK_SIZE = 700           # estimate on a small copy: fast and denoises


def _ink(img: Image.Image) -> Image.Image:
    g = img.convert("L")
    g.thumbnail((WORK_SIZE, WORK_SIZE))
    arr = np.asarray(g, dtype=np.float32)
    ink = (arr < arr.mean() - arr.std()).astype(np.uint8) * 255
    return Image.fromarray(ink, mode="L")


def _sharpness(ink: Image.Image, angle: float) -> float:
    rotated = ink.rotate(angle, resample=Image.Resampling.BILINEAR, fillcolor=0)
    rows = np.asarray(rotated, dtype=np.float32).sum(axis=1)
    return float(np.var(rows))


def estimate_skew(img: Image.Image) -> float:
    """Angle in degrees to pass to Image.rotate() to straighten the page (0.0 when unsure)."""
    ink = _ink(img)
    if not np.asarray(ink).any():
        return 0.0  # blank page
    base = _sharpness(ink, 0.0)
    best_angle, best = 0.0, base
    for a in np.arange(-MAX_ANGLE, MAX_ANGLE + STEP / 2, STEP):
        s = _sharpness(ink, float(a))
        if s > best:
            best_angle, best = float(a), s
    if abs(best_angle) < MIN_ANGLE or base <= 0 or best < base * MIN_IMPROVEMENT:
        return 0.0
    return best_angle


def deskew(img: Image.Image) -> Image.Image:
    angle = estimate_skew(img)
    if angle == 0.0:
        return img
    return img.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=(255, 255, 255) if img.mode == "RGB" else 255)
