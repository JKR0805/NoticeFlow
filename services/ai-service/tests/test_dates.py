from datetime import date, datetime, time
from zoneinfo import ZoneInfo

import pytest

from app.dates import compare_with_model, resolve, to_record_fields

IST = ZoneInfo("Asia/Kolkata")
# Friday 20 Nov 2026, 18:04 IST
ANCHOR = datetime(2026, 11, 20, 18, 4, tzinfo=IST)


def codes(r):
    return [w.code for w in r.warnings]


def test_dd_mm_yyyy_is_default_and_unambiguous_when_day_over_12():
    r = resolve("25/12/2026", ANCHOR)
    assert r.date == date(2026, 12, 25)
    assert codes(r) == []


def test_day_month_ambiguity_is_flagged_and_dmy_wins():
    r = resolve("04/05/2026", ANCHOR)
    assert r.date == date(2026, 5, 4)  # 4 May, not 5 April
    assert "ambiguous_day_month" in codes(r)


def test_same_day_and_month_is_not_ambiguous():
    assert codes(resolve("11/11/2026", ANCHOR)) == []


def test_mdy_order_can_be_configured():
    r = resolve("04/05/2026", ANCHOR, date_order="MDY")
    assert r.date == date(2026, 4, 5)
    assert "ambiguous_day_month" in codes(r)


def test_invalid_as_dmy_falls_back_with_warning():
    r = resolve("12/25/2026", ANCHOR)
    assert r.date == date(2026, 12, 25)
    assert "ambiguous_day_month" in codes(r)


def test_impossible_date_is_rejected():
    r = resolve("31/02/2026", ANCHOR)
    assert r.date is None
    assert "missing_field" in codes(r)


def test_two_digit_year_and_dash_and_dot_separators():
    assert resolve("25-12-26", ANCHOR).date == date(2026, 12, 25)
    assert resolve("25.12.2026", ANCHOR).date == date(2026, 12, 25)


def test_missing_year_uses_next_occurrence_with_warning():
    r = resolve("15/01", ANCHOR)  # Jan 15 already passed in 2026 -> 2027
    assert r.date == date(2027, 1, 15)
    assert "ambiguous_year" in codes(r)
    assert resolve("25/12", ANCHOR).date == date(2026, 12, 25)


def test_textual_dates():
    assert resolve("12 Dec 2026", ANCHOR).date == date(2026, 12, 12)
    assert resolve("December 12, 2026", ANCHOR).date == date(2026, 12, 12)
    assert resolve("12th of December 2026", ANCHOR).date == date(2026, 12, 12)
    r = resolve("Dec 12", ANCHOR)
    assert r.date == date(2026, 12, 12) and "ambiguous_year" in codes(r)


def test_relative_dates_resolve_against_anchor_and_warn():
    r = resolve("tomorrow", ANCHOR)
    assert r.date == date(2026, 11, 21)
    assert "relative_date_anchor" in codes(r)
    assert resolve("day after tomorrow", ANCHOR).date == date(2026, 11, 22)
    assert resolve("next Monday", ANCHOR).date == date(2026, 11, 23)
    assert resolve("this Friday", ANCHOR).date == date(2026, 11, 20)  # anchor is a Friday
    assert resolve("next Friday", ANCHOR).date == date(2026, 11, 27)


def test_weekday_label_does_not_override_explicit_date():
    # Regression: "Mon 14/12/2026" once resolved to the next Monday after the anchor.
    r = resolve("Mon 14/12/2026 10:00-13:00", ANCHOR)
    assert r.date == date(2026, 12, 14)
    assert "relative_date_anchor" not in codes(r)
    assert (r.start_time, r.end_time) == (time(10, 0), time(13, 0))
    r = resolve("Deadline Sat 12 Dec", ANCHOR)
    assert r.date == date(2026, 12, 12)
    assert "relative_date_anchor" not in codes(r)
    assert resolve("Exam on 14th Dec (Monday) at 2 PM", ANCHOR).date == date(2026, 12, 14)


def test_anchor_type_is_named_in_warning():
    r = resolve("tomorrow", ANCHOR, anchor_type="original_sent_at")
    assert "original_sent_at" in r.warnings[0].message


def test_time_range_with_meridiems():
    r = resolve("12/12/2026 9:30 AM - 12:30 PM", ANCHOR)
    assert (r.start_time, r.end_time) == (time(9, 30), time(12, 30))


def test_time_range_borrows_end_meridiem_and_flips_when_needed():
    r = resolve("12/12/2026, 9:30 - 12:30 PM", ANCHOR)
    assert (r.start_time, r.end_time) == (time(9, 30), time(12, 30))
    r = resolve("12/12/2026, 2:00 - 5:00 PM", ANCHOR)
    assert (r.start_time, r.end_time) == (time(14, 0), time(17, 0))


def test_24_hour_times_and_dot_separator():
    r = resolve("12/12/2026 14:00 to 17:00", ANCHOR)
    assert (r.start_time, r.end_time) == (time(14, 0), time(17, 0))
    assert resolve("12/12/2026 9.30 am", ANCHOR).start_time == time(9, 30)


def test_noon_and_midnight():
    assert resolve("12/12/2026 12 pm", ANCHOR).start_time == time(12, 0)
    assert resolve("12/12/2026 12 am", ANCHOR).start_time == time(0, 0)


def test_date_digits_are_not_mistaken_for_times():
    r = resolve("12-12-2026", ANCHOR)
    assert r.date == date(2026, 12, 12)
    assert r.start_time is None


def test_bare_numbers_are_not_times():
    assert resolve("12/12/2026 Room 304", ANCHOR).start_time is None


def test_end_before_start_is_flagged():
    r = resolve("12/12/2026 14:00 - 13:00", ANCHOR)
    assert "conflicting_times" in codes(r)


def test_no_date_reports_missing_field():
    r = resolve("see notice board", ANCHOR)
    assert r.date is None and "missing_field" in codes(r)


# ---- mapping to schema fields: never invent a time

def test_date_only_stays_a_date_and_is_all_day():
    f = to_record_fields(resolve("12/12/2026", ANCHOR), "Asia/Kolkata")
    assert f == {"start_at": None, "start_date": "2026-12-12", "end_at": None, "end_date": None, "is_all_day": True}


def test_date_and_time_become_aware_timestamps():
    f = to_record_fields(resolve("12/12/2026 9:30 AM - 12:30 PM", ANCHOR), "Asia/Kolkata")
    assert f["start_at"] == "2026-12-12T09:30:00+05:30"
    assert f["end_at"] == "2026-12-12T12:30:00+05:30"
    assert f["start_date"] is None and f["is_all_day"] is False


def test_due_date_only_vs_due_with_time():
    assert to_record_fields(resolve("20/12/2026", ANCHOR), "Asia/Kolkata", "due") == {"due_at": None, "due_date": "2026-12-20"}
    f = to_record_fields(resolve("20/12/2026 11:59 PM", ANCHOR), "Asia/Kolkata", "due")
    assert f == {"due_at": "2026-12-20T23:59:00+05:30", "due_date": None}


def test_nothing_is_invented_when_no_date():
    f = to_record_fields(resolve("sometime", ANCHOR), "Asia/Kolkata")
    assert f["start_at"] is None and f["start_date"] is None


def test_date_range_without_times_gives_end_date():
    f = to_record_fields(resolve("12/12/2026 to 15/12/2026", ANCHOR), "Asia/Kolkata")
    assert f["start_date"] == "2026-12-12" and f["end_date"] == "2026-12-15"


# ---- model vs parser

def test_model_agreement():
    r = resolve("12/12/2026", ANCHOR)
    assert compare_with_model(r, "2026-12-12T09:30:00+05:30") is None
    w = compare_with_model(r, "2026-12-05T09:30:00+05:30")
    assert w is not None and w.code == "model_parser_disagreement"
    assert compare_with_model(r, "garbage").code == "model_parser_disagreement"
    assert compare_with_model(resolve("nothing", ANCHOR), "2026-12-12") is None


@pytest.mark.parametrize("text", ["", "   ", "abc"])
def test_empty_inputs_do_not_crash(text):
    assert resolve(text, ANCHOR).date is None
