from datetime import datetime
from zoneinfo import ZoneInfo

from app.postprocess import apply_date_resolution
from app.schemas_generated.notice_record import NoticeRecordDraft

IST = ZoneInfo("Asia/Kolkata")
ANCHOR = datetime(2026, 11, 20, 18, 4, tzinfo=IST)


def base(**over):
    rec = {
        "record_type": "exam", "title": "DBMS", "timezone": "Asia/Kolkata", "is_all_day": False,
        "evidence": [{"field_name": "start_at", "page": 1, "table_row": 4, "quoted_text": "DBMS 12/12/2026"}],
        "warnings": [], "raw_date_text": "12/12/2026 9:30 AM - 12:30 PM",
    }
    rec.update(over)
    return rec


def codes(rec):
    return [w["code"] for w in rec["warnings"]]


def run(rec):
    return apply_date_resolution(rec, ANCHOR, "received_at", "Asia/Kolkata", "DMY")


def test_deterministic_dates_override_model():
    out = run(base(start_at="2026-12-05T09:30:00+05:30"))  # model got the day wrong
    assert out["start_at"] == "2026-12-12T09:30:00+05:30"
    assert out["end_at"] == "2026-12-12T12:30:00+05:30"
    assert "model_parser_disagreement" in codes(out)


def test_agreeing_model_adds_no_disagreement():
    out = run(base(start_at="2026-12-12T09:30:00+05:30"))
    assert "model_parser_disagreement" not in codes(out)


def test_date_only_notice_becomes_all_day_without_invented_time():
    out = run(base(raw_date_text="12/12/2026", start_at="2026-12-12T00:00:00+05:30"))
    assert out["start_at"] is None and out["start_date"] == "2026-12-12" and out["is_all_day"] is True


def test_assignment_uses_due_fields():
    out = run(base(record_type="assignment", raw_date_text="20/12/2026",
                   evidence=[{"field_name": "due_date", "quoted_text": "due 20/12/2026"}]))
    assert out["due_date"] == "2026-12-20" and out["due_at"] is None
    assert out["is_all_day"] is False
    assert "missing_field" not in codes(out)


def test_unparseable_text_keeps_model_date_but_warns():
    out = run(base(raw_date_text="Dec. twelfth", start_at="2026-12-12T09:30:00+05:30"))
    assert out["start_at"] == "2026-12-12T09:30:00+05:30"
    assert "model_parser_disagreement" in codes(out)


def test_model_date_without_raw_text_is_flagged():
    out = run(base(raw_date_text=None, start_at="2026-12-12T09:30:00+05:30"))
    assert "model_parser_disagreement" in codes(out)


def test_missing_evidence_for_date_is_flagged():
    out = run(base(evidence=[{"field_name": "title"}]))
    assert any(w["code"] == "missing_field" and "evidence" in w["message"] for w in out["warnings"])


def test_dateless_event_is_flagged_but_announcement_is_not():
    # Live miss: an internship came back with no date and nothing told the reviewer.
    out = run(base(record_type="opportunity", raw_date_text=None, evidence=[]))
    assert any(w["code"] == "missing_field" and "No date" in w["message"] for w in out["warnings"])
    ann = run(base(record_type="announcement", raw_date_text=None, evidence=[]))
    assert not any("No date" in (w["message"] or "") for w in ann["warnings"])


def test_anchor_recorded_and_output_validates_against_schema():
    out = run(base())
    assert out["date_anchor"]["type"] == "received_at"
    NoticeRecordDraft.model_validate(out)  # must satisfy the generated model


def test_ambiguous_date_surfaces_warning_on_record():
    out = run(base(raw_date_text="04/05/2026"))
    assert "ambiguous_day_month" in codes(out)
