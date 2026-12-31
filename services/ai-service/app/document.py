"""Bytes + MIME type -> PageInput list. Shared by the worker pipeline and the evaluation harness."""
from __future__ import annotations

import logging

from .errors import PermanentFailure
from .image.preprocess import prepare_image
from .logs import stage
from .ocr.engine import ocr_text
from .pdf.render import render_pdf_pages
from .providers.base import PageInput

log = logging.getLogger("noticeflow.pipeline")
MAX_TEXT_CHARS = 20_000
MAX_NOTE_CHARS = 1_000


def page_from_text(body_text: str | None) -> PageInput | None:
    """A text-only source (e.g. a WhatsApp message) as a single page. Empty or blank text is no page."""
    if body_text is None or not body_text.strip():
        return None
    # attachment_id stays None: there is no file, so evidence points at the message text itself.
    return PageInput(page_number=1, native_text=body_text.strip()[:MAX_TEXT_CHARS])


def page_from_transcript(text: str, attachment_id: str) -> PageInput:
    """A voice note's transcript as one native-text page. Evidence cites the voice attachment, so the review screen
    can play the original. Silence (an empty transcript) is a permanent failure with a readable reason."""
    t = text.strip()
    if not t:
        raise PermanentFailure("no speech was found in the voice note")
    return PageInput(page_number=1, native_text=t[:MAX_TEXT_CHARS], attachment_id=attachment_id)


def pages_from_file(
    data: bytes, mime_type: str, attachment_id: str | None, max_pages: int, pdf_vision: str = "auto", ocr: bool = False
) -> list[PageInput]:
    """`ocr`: run local OCR on pages that have an image but no native text layer (photos, scans)."""
    if mime_type == "application/pdf":
        pages = render_pdf_pages(data, attachment_id, max_pages, pdf_vision)
    elif mime_type.startswith("image/"):
        if max_pages < 1:
            raise PermanentFailure("too many pages")
        pages = [PageInput(page_number=1, image_png=prepare_image(data), attachment_id=attachment_id)]
    else:
        raise PermanentFailure(f"unsupported file type {mime_type}")
    if ocr:
        for p in pages:
            if p.image_png is not None and not p.native_text:
                with stage(log, "ocr", page=p.page_number):
                    p.ocr_text = ocr_text(p.image_png)
    return pages
