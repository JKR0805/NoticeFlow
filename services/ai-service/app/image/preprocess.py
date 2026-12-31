"""Image preprocessing: safe decode, orientation fix, downscale, re-encode as JPEG (plan §10 step 4, §16).

Neurons and latency scale with image size, so large photos are downscaled. Decoding untrusted images
is bounded to avoid decompression bombs.
"""
from __future__ import annotations

import io

from PIL import Image, ImageOps, UnidentifiedImageError

from ..errors import PermanentFailure
from .deskew import deskew

MAX_PIXELS = 50_000_000  # reject anything larger before decoding
MAX_SIDE = 1600
Image.MAX_IMAGE_PIXELS = MAX_PIXELS


def prepare_image(data: bytes, max_side: int = MAX_SIDE) -> bytes:
    """Return a JPEG no larger than `max_side` on its longest edge, upright, RGB."""
    try:
        with Image.open(io.BytesIO(data)) as source:
            if source.width * source.height > MAX_PIXELS:
                raise PermanentFailure("image dimensions are too large")
            img: Image.Image = ImageOps.exif_transpose(source)  # honour camera rotation
            if img.mode not in ("RGB", "L"):
                # Flatten transparency onto white so text does not turn black.
                rgba = img.convert("RGBA")
                background = Image.new("RGB", rgba.size, "white")
                background.paste(rgba, mask=rgba.split()[3])
                img = background
            elif img.mode == "L":
                img = img.convert("RGB")
            img = deskew(img)  # straighten slanted photos before downscaling
            if max(img.size) > max_side:
                img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            img.save(out, format="JPEG", quality=90, optimize=True)
            return out.getvalue()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as err:
        raise PermanentFailure(f"image could not be decoded: {type(err).__name__}") from None
