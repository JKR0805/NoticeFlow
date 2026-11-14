"""PDF -> PageInput list (plan §10 steps 2-5).

- A page with a usable text layer is sent as TEXT ONLY in "auto" mode (far cheaper than vision).
- A page without one (scanned) is rendered to an image; any text found is still passed along.
- PDFs are untrusted: encrypted, corrupt, empty and over-long files fail permanently before any
  rendering; render size is bounded; nothing in the PDF (links, scripts, forms) is ever followed.
"""
from __future__ import annotations

import pymupdf

from ..errors import PermanentFailure
from ..image.preprocess import MAX_SIDE, prepare_image
from ..providers.base import PageInput

MIN_TEXT_CHARS = 80  # below this a page is treated as scanned / image-only
RENDER_DPI = 150


def render_pdf_pages(
    data: bytes,
    attachment_id: str | None,
    max_pages: int,
    vision: str = "auto",
) -> list[PageInput]:
    """`vision`: "auto" (image only when there is no text layer) or "always" (image + text for every page)."""
    if max_pages < 1:
        raise PermanentFailure("too many pages")
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception:  # noqa: BLE001 - any parser failure means unusable input
        raise PermanentFailure("PDF could not be opened (corrupt or not a PDF)") from None

    with doc:
        if doc.needs_pass or doc.is_encrypted:
            raise PermanentFailure("PDF is password-protected")
        if doc.page_count == 0:
            raise PermanentFailure("PDF has no pages")
        if doc.page_count > max_pages:
            raise PermanentFailure(f"PDF has {doc.page_count} pages (limit {max_pages})")

        pages: list[PageInput] = []
        for index in range(doc.page_count):
            try:
                page = doc.load_page(index)
                text = page.get_text("text", sort=True).strip()
                has_text = len(text) >= MIN_TEXT_CHARS
                image: bytes | None = None
                if vision == "always" or not has_text:
                    longest = max(page.rect.width, page.rect.height)
                    if not longest or longest != longest:  # zero or NaN page size
                        raise PermanentFailure(f"PDF page {index + 1} has an invalid size")
                    scale = min(RENDER_DPI / 72, MAX_SIDE / longest)  # bound the pixmap, whatever the page size
                    pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
                    image = prepare_image(pix.tobytes("png"))
            except PermanentFailure:
                raise
            except Exception:  # noqa: BLE001
                raise PermanentFailure(f"PDF page {index + 1} could not be read") from None
            pages.append(
                PageInput(page_number=index + 1, image_png=image, native_text=text or None, attachment_id=attachment_id)
            )
        return pages
