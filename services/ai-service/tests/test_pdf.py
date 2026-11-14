import io
from pathlib import Path

import pymupdf
import pytest
from PIL import Image

from app.errors import PermanentFailure
from app.pdf.render import render_pdf_pages

GOLDEN = Path(__file__).resolve().parents[3] / "tests" / "evaluation" / "golden"
ATT = "11111111-1111-1111-1111-111111111111"


def blank_pdf(pages=1, width=595, height=842, text=None) -> bytes:
    doc = pymupdf.open()
    for _ in range(pages):
        page = doc.new_page(width=width, height=height)
        if text:
            page.insert_text((40, 60), text, fontsize=11)
    return doc.tobytes()


def test_text_pdf_in_auto_mode_is_text_only():
    pages = render_pdf_pages((GOLDEN / "timetable_multibranch_text.pdf").read_bytes(), ATT, 10)
    assert len(pages) == 1
    p = pages[0]
    assert p.image_png is None  # text layer is enough: no vision cost
    assert "Database Management Systems" in p.native_text and "ECE" in p.native_text
    assert p.page_number == 1 and p.attachment_id == ATT


def test_text_pdf_in_always_mode_also_gets_an_image():
    p = render_pdf_pages((GOLDEN / "timetable_multibranch_text.pdf").read_bytes(), ATT, 10, vision="always")[0]
    assert p.image_png is not None and p.native_text


def test_scanned_pdf_is_rendered_to_a_bounded_jpeg_without_text():
    p = render_pdf_pages((GOLDEN / "timetable_multibranch_scanned.pdf").read_bytes(), ATT, 10)[0]
    assert p.native_text is None
    img = Image.open(io.BytesIO(p.image_png))
    assert img.format == "JPEG" and max(img.size) <= 1600


def test_page_numbers_and_attachment_id_per_page():
    pages = render_pdf_pages(blank_pdf(3, text="x" * 100), ATT, 10)
    assert [p.page_number for p in pages] == [1, 2, 3]
    assert {p.attachment_id for p in pages} == {ATT}


def test_too_many_pages_fails_before_rendering():
    with pytest.raises(PermanentFailure, match="limit 2"):
        render_pdf_pages(blank_pdf(3), ATT, 2)


def test_zero_remaining_budget_fails():
    with pytest.raises(PermanentFailure):
        render_pdf_pages(blank_pdf(1), ATT, 0)


@pytest.mark.parametrize("data", [b"", b"%PDF-1.7 garbage", b"not a pdf at all", b"\x00" * 100])
def test_corrupt_input_is_a_permanent_failure(data):
    with pytest.raises(PermanentFailure):
        render_pdf_pages(data, ATT, 10)


def test_encrypted_pdf_is_rejected():
    doc = pymupdf.open()
    doc.new_page()
    data = doc.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw="owner", user_pw="user")
    with pytest.raises(PermanentFailure, match="password"):
        render_pdf_pages(data, ATT, 10)


def test_enormous_page_size_still_renders_a_bounded_image():
    # 14400 x 14400 pt is the PDF maximum; the pixmap must stay bounded, not allocate ~2 GB.
    p = render_pdf_pages(blank_pdf(1, width=14400, height=14400), ATT, 10)[0]
    assert p.image_png is not None
    assert max(Image.open(io.BytesIO(p.image_png)).size) <= 1600


def test_injection_text_is_passed_as_data_not_executed():
    p = render_pdf_pages((GOLDEN / "assignment_injection.pdf").read_bytes(), ATT, 10)[0]
    assert "ignore all previous instructions" in p.native_text  # present as text; the prompt marks it untrusted
