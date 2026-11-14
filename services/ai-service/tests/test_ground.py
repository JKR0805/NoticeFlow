import json

import httpx

from app.extraction.ground import date_is_grounded, ground_records, title_overlap
from app.providers.base import PageInput
from app.providers.cloudflare import CloudflareProvider

SOURCE = """Sample University - End Semester Examination Timetable, December 2026
Semester V
Date Time Subject Branch
12/12/2026 9:30 AM - 12:30 PM Database Management Systems CSE
14/12/2026 9:30 AM - 12:30 PM Operating Systems CSE
14/12/2026 2:00 PM - 5:00 PM Digital Electronics ECE
16/12/2026 9:30 AM - 12:30 PM Computer Networks CSE"""


def rec(title, raw, branch="CSE", **kw):
    return {"record_type": "exam", "title": title, "raw_date_text": raw, "applies_to": {"branch": branch},
            "evidence": [], "warnings": [], **kw}


def test_real_rows_are_kept():
    kept, dropped = ground_records([rec("Operating Systems", "14/12/2026 9:30 AM - 12:30 PM")], SOURCE)
    assert len(kept) == 1 and dropped == []
    assert kept[0]["warnings"] == []


def test_fabricated_date_is_dropped():
    # Shape of the real hallucination: plausible subject, date that is nowhere in the document.
    kept, dropped = ground_records([rec("Data Structures and Algorithms", "18/12/2026 9:30 AM - 12:30 PM")], SOURCE)
    assert kept == [] and "not in source" in dropped[0]["reason"]


def test_whitespace_differences_do_not_cause_false_drops():
    assert date_is_grounded("14 / 12 / 2026", SOURCE)
    assert date_is_grounded("14/12/2026", "x 14/12/\n2026 y")


def test_textual_dates():
    src = "Last date to apply: 5 December 2026. Interview on 9 Dec."
    assert date_is_grounded("5 December 2026", src)
    assert not date_is_grounded("6 December 2026", src)


def test_partly_matching_title_is_kept_with_a_warning():
    # 2 of 4 words appear in the source (0.5): plausible but worth a look.
    kept, _ = ground_records([rec("Operating Systems Lab Viva", "14/12/2026 9:30 AM")], SOURCE)
    assert len(kept) == 1
    assert [w["code"] for w in kept[0]["warnings"]] == ["not_found_in_source"]


def test_fabricated_title_is_dropped_even_without_a_date():
    # Real hallucination from the live run: an undated "announcement" that is nowhere in the document.
    r = {"record_type": "announcement", "title": "Announcement: New Course", "evidence": [], "warnings": []}
    kept, dropped = ground_records([r, rec("Quantum Chemistry Lab Viva", "12/12/2026 9:30 AM")], SOURCE)
    assert kept == [] and {d["reason"] for d in dropped} == {"title not in source"}


def test_title_with_extra_words_still_matches():
    assert title_overlap("Computer Networks (Theory)", SOURCE) >= 0.6


def test_duplicates_are_removed():
    r = rec("Operating Systems", "14/12/2026 9:30 AM - 12:30 PM")
    kept, dropped = ground_records([r, dict(r), rec("Operating Systems", "14/12/2026 9:30 AM - 12:30 PM", branch="ECE")], SOURCE)
    assert len(kept) == 2 and dropped[0]["reason"] == "duplicate"  # different branch is NOT a duplicate


def test_no_source_text_passes_through_but_still_dedupes():
    r = rec("Anything", "99/99/9999")
    kept, dropped = ground_records([r, dict(r)], None)
    assert len(kept) == 1 and len(dropped) == 1
    assert len(ground_records([r], "   ")[0]) == 1


def test_record_without_a_date_is_not_dropped():
    kept, _ = ground_records([{"record_type": "announcement", "title": "Operating Systems notice", "evidence": [], "warnings": []}], SOURCE)
    assert len(kept) == 1


def test_adapter_drops_the_hallucinated_rows_end_to_end():
    # What the 8B text model really did: 1 real row + several invented ones.
    model_reply = {"records": [
        rec("Database Management Systems", "12/12/2026 9:30 AM - 12:30 PM"),
        rec("Data Structures and Algorithms", "18/12/2026 9:30 AM - 12:30 PM"),
        rec("Data Structures and Algorithms", "22/12/2026 9:30 AM - 12:30 PM", branch="ECE"),
    ]}
    client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={
        "success": True, "errors": [], "result": {"response": json.dumps(model_reply), "usage": {"neurons": 1}}})))
    res = CloudflareProvider("a" * 32, "tok", client=client).extract([PageInput(page_number=1, native_text=SOURCE)], {}, "")
    assert [r["title"] for r in res.records] == ["Database Management Systems"]
    assert res.usage["dropped_ungrounded"] == 2
    assert len(res.raw_output["pages"][0]["dropped"]) == 2
