from pathlib import Path

import pytest

from app.dates import date_mentions
from app.extraction.backfill import backfill_dates, quote_on_page, verify_evidence
from app.extraction.ground import date_is_grounded, ground_records, title_overlap
from app.ocr.engine import group_rows, ocr_text

GOLDEN = Path(__file__).resolve().parents[3] / "tests" / "evaluation" / "golden"


# ---- OCR row reconstruction (pure)

def test_group_rows_joins_boxes_on_one_visual_row_left_to_right():
    items = [(520, 194, 24, "Operating Systems"), (30, 195, 24, "14/12/2026"), (220, 193, 24, "9:30AM"),
             (30, 250, 24, "16/12/2026"), (520, 251, 24, "Networks")]
    out = group_rows(items).splitlines()
    assert out == ["14/12/2026   9:30AM   Operating Systems", "16/12/2026   Networks"]


def test_group_rows_tolerates_slight_vertical_jitter_and_empty_input():
    assert group_rows([(0, 100, 20, "a"), (50, 108, 20, "b")]) == "a   b"
    assert group_rows([]) == ""


def test_real_ocr_reads_the_timetable_fixture_rows():
    text = ocr_text((GOLDEN / "timetable_multibranch.png").read_bytes())
    assert text is not None
    rows = [r for r in text.splitlines() if "12/12/2026" in r]
    assert rows and "CSE" in rows[0]  # date and branch land on the same reconstructed row
    assert any("14/12/2026" in r and "ECE" in r for r in text.splitlines())


def test_ocr_of_garbage_returns_none_not_an_exception():
    assert ocr_text(b"not an image") is None


# ---- whitespace-insensitive grounding (OCR glues words together)

def test_glued_ocr_words_still_ground():
    ocr = "12/12/2026   9:30AM-12:30PM   DatabaseManagementSystems   CSE"
    assert title_overlap("Database Management Systems", ocr) == 1.0
    assert date_is_grounded("12/12/2026 9:30 AM - 12:30 PM", ocr)


def test_numbers_match_whole_not_as_substrings():
    assert not date_is_grounded("6 December 2026", "apply by 5 December 2026")
    assert date_is_grounded("5 December 2026", "apply by 5December2026")  # glued by OCR


REC = {"record_type": "exam", "title": "Operating Systems", "raw_date_text": "20/12/2026 9:30 AM", "evidence": [], "warnings": []}


def test_strict_drops_but_lenient_warns_when_only_the_date_is_missing():
    src = "Operating Systems   CSE   21/12/2026"  # same title, date misread/different
    kept, dropped = ground_records([REC], src, strict=True)
    assert kept == [] and dropped
    kept, dropped = ground_records([REC], src, strict=False)
    assert len(kept) == 1 and not dropped
    assert [w["code"] for w in kept[0]["warnings"]] == ["not_found_in_source"]


def test_lenient_still_drops_when_neither_date_nor_title_is_found():
    kept, dropped = ground_records([REC], "Canteen menu   rice   dal", strict=False)
    assert kept == [] and "neither" in dropped[0]["reason"]


# ---- evidence verification

def test_fabricated_evidence_is_removed_and_real_or_slightly_misread_evidence_kept():
    page = "Apply by 10 January 2027 at careers.acme-robotics.example"
    rec = {**REC, "evidence": [
        {"field_name": "start_at", "quoted_text": "Apply by 10 January 2027"},      # on the page
        {"field_name": "start_at", "quoted_text": "Apply by 1O January 2027"},      # one OCR-style slip
        {"field_name": "title", "quoted_text": "Registration closes tomorrow"},     # invented
        {"field_name": "location"},                                                  # no quote: kept
    ]}
    (out,), removed = verify_evidence([rec], page)
    assert removed == 1
    assert [e["field_name"] for e in out["evidence"]] == ["start_at", "start_at", "location"]


def test_quote_on_page_basics():
    assert quote_on_page("Database Management", "DatabaseManagementSystems")
    assert not quote_on_page("completely different words here", "DatabaseManagementSystems")
    assert verify_evidence([REC], None) == ([REC], 0)


# ---- date mentions and backfill

def test_date_mentions_counts_distinct_calendar_dates_only():
    assert date_mentions("Apply by 10 January 2027 at careers.acme.example") == ["10 January 2027"]
    assert len(date_mentions("Exam 24 January 2027. Registration closes 15 December 2026.")) == 2
    assert date_mentions("12/12/2026 and again 12/12/2026") == ["12/12/2026"]  # same date = one mention
    assert date_mentions("Room 304, 8 weeks, Rs. 20,000") == []
    assert date_mentions("tomorrow at 10 AM") == []  # relative words are not calendar dates


def test_backfill_uses_the_single_date_on_the_page_and_says_so():
    page = "Acme Robotics - Summer Internship 2027\nApply by 10 January 2027 at careers.acme.example"
    rec = {"record_type": "opportunity", "title": "Summer Internship 2027", "evidence": [], "warnings": []}
    (out,), n = backfill_dates([rec], page, 1, "att-1")
    assert n == 1 and "10 January 2027" in out["raw_date_text"]
    assert out["evidence"][0]["quoted_text"].startswith("Apply by 10 January 2027")
    assert out["evidence"][0]["attachment_id"] == "att-1" and out["evidence"][0]["field_name"] == "start_at"
    assert out["warnings"][0]["code"] == "date_inferred_from_page"


def test_backfill_uses_due_evidence_for_deadline_types():
    page = "Submit by 20/12/2026 through the portal."
    (out,), _ = backfill_dates([{"record_type": "assignment", "title": "A3", "evidence": [], "warnings": []}], page, 1, None)
    assert out["evidence"][0]["field_name"] == "due_at"


@pytest.mark.parametrize("page", [
    "Exam 24 January 2027. Registration closes 15 December 2026.",  # two dates: ambiguous, never guess
    "No date appears here at all.",
    "",
    None,
])
def test_backfill_never_guesses(page):
    rec = {"record_type": "exam", "title": "X", "evidence": [], "warnings": []}
    assert backfill_dates([rec], page, 1, None) == ([rec], 0)


def test_date_evidence_is_added_from_the_page_when_the_model_cited_none():
    # Live case: the model read "Apply by 10 January 2027" correctly but cited evidence only for the title.
    from app.extraction.backfill import add_date_evidence

    page = "Acme Robotics - Summer Internship 2027\nApply by 10 January 2027 at careers.acme.example"
    rec = {"record_type": "opportunity", "title": "Internship", "raw_date_text": "Apply by 10 January 2027",
           "evidence": [{"field_name": "title", "quoted_text": "Summer Internship 2027"}], "warnings": []}
    (out,), n = add_date_evidence([rec], page, 1, "att-1")
    assert n == 1
    added = out["evidence"][-1]
    assert added["field_name"] == "start_at" and added["attachment_id"] == "att-1"
    assert added["quoted_text"].startswith("Apply by 10 January 2027")  # a real line from the page


def test_date_evidence_is_not_added_when_present_or_when_the_text_is_not_on_the_page():
    from app.extraction.backfill import add_date_evidence

    page = "Apply by 10 January 2027"
    has = {"record_type": "exam", "title": "X", "raw_date_text": "10 January 2027", "warnings": [],
           "evidence": [{"field_name": "start_at", "quoted_text": "10 January 2027"}]}
    invented = {"record_type": "exam", "title": "X", "raw_date_text": "25 March 2031", "evidence": [], "warnings": []}
    assert add_date_evidence([has, invented], page, 1, None) == ([has, invented], 0)
    assert add_date_evidence([invented], None, 1, None) == ([invented], 0)


def test_backfill_leaves_records_that_already_have_a_date_or_are_announcements():
    page = "Apply by 10 January 2027"
    dated = {**REC}
    ann = {"record_type": "announcement", "title": "Hello", "evidence": [], "warnings": []}
    out, n = backfill_dates([dated, ann], page, 1, None)
    assert n == 0 and out == [dated, ann]
