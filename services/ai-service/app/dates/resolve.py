"""Deterministic date/time resolution (plan §10 step 8, §12).

The LLM reports the raw date text it saw; THIS module decides the final value. It never invents a
time: a date with no time stays a date. Ambiguity is reported as warnings, never silently guessed.
Warning codes match packages/schemas/notice-record.schema.json.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

Day = date  # `Resolved` has a field called `date`, which would hide the type inside the class

_MONTHS = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3, "april": 4, "apr": 4,
    "may": 5, "june": 6, "jun": 6, "july": 7, "jul": 7, "august": 8, "aug": 8,
    "september": 9, "sept": 9, "sep": 9, "october": 10, "oct": 10, "november": 11, "nov": 11,
    "december": 12, "dec": 12,
}
_WEEKDAYS = {
    "monday": 0, "mon": 0, "tuesday": 1, "tue": 1, "tues": 1, "wednesday": 2, "wed": 2,
    "thursday": 3, "thu": 3, "thur": 3, "thurs": 3, "friday": 4, "fri": 4, "saturday": 5, "sat": 5,
    "sunday": 6, "sun": 6,
}
_MONTH_RE = "|".join(sorted(_MONTHS, key=len, reverse=True))
_WEEKDAY_RE = "|".join(sorted(_WEEKDAYS, key=len, reverse=True))

# 12/05/2026, 12-05-26, 12/05 (year optional); dotted form requires a year so "9.30" is not a date.
_NUMERIC = re.compile(
    r"(?<![\d:.])(\d{1,2})(?:([/\-])(\d{1,2})(?:\2(\d{4}|\d{2}))?|\.(\d{1,2})\.(\d{4}|\d{2}))(?![\d:])"
)
_DAY_MONTH = re.compile(
    rf"\b(\d{{1,2}})(?:st|nd|rd|th)?\s+(?:of\s+)?({_MONTH_RE})\b\.?(?:,?\s*(\d{{4}}))?", re.IGNORECASE
)
_MONTH_DAY = re.compile(
    rf"\b({_MONTH_RE})\b\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?\b(?:,?\s*(\d{{4}}))?", re.IGNORECASE
)
_RELATIVE_SIMPLE = re.compile(r"\b(day after tomorrow|tomorrow|today|tonight|yesterday)\b", re.IGNORECASE)
_RELATIVE_WEEKDAY = re.compile(rf"\b(next|this|coming)?\s*({_WEEKDAY_RE})\b", re.IGNORECASE)

_T = r"(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?"
_TIME_RANGE = re.compile(rf"(?<![\d:.]){_T}\s*(?:-|–|—|to|till|until)\s*{_T}(?![\d:])", re.IGNORECASE)
_TIME_SINGLE = re.compile(rf"(?<![\d:.]){_T}(?![\d:])", re.IGNORECASE)


@dataclass(frozen=True)
class Warn:
    code: str
    message: str


@dataclass
class Resolved:
    date: Day | None = None
    end_date: Day | None = None
    start_time: time | None = None
    end_time: time | None = None
    warnings: list[Warn] = field(default_factory=list)


def _valid(y: int, m: int, d: int) -> date | None:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def _year(y: str | None) -> int | None:
    if y is None:
        return None
    return 2000 + int(y) if len(y) == 2 else int(y)


def _with_year(m: int, d: int, year: int | None, anchor: date, warnings: list[Warn], text: str) -> date | None:
    """Missing year: nearest occurrence on/after the anchor date, with a warning."""
    if year is not None:
        return _valid(year, m, d)
    candidate = _valid(anchor.year, m, d)
    if candidate is None:
        return None
    if candidate < anchor:
        candidate = _valid(anchor.year + 1, m, d) or candidate
    warnings.append(Warn("ambiguous_year", f"No year in '{text}'; assumed {candidate.year}."))
    return candidate


def _find_dates(text: str, anchor: date, anchor_type: str, date_order: str, warnings: list[Warn]) -> tuple[list[date], str]:
    """Return dates in order of appearance plus the text with date spans blanked (so times can be parsed)."""
    found: list[tuple[int, date]] = []
    masked = text

    def blank(span: tuple[int, int]) -> None:
        nonlocal masked
        masked = masked[: span[0]] + " " * (span[1] - span[0]) + masked[span[1]:]

    for m in _NUMERIC.finditer(text):
        if m.group(3) is not None:
            a, b, y = int(m.group(1)), int(m.group(3)), _year(m.group(4))
        else:
            a, b, y = int(m.group(1)), int(m.group(5)), _year(m.group(6))
        day, month = (a, b) if date_order == "DMY" else (b, a)
        primary = (month, day)
        swapped = (day, month)
        chosen: tuple[int, int] | None = None
        if 1 <= primary[0] <= 12 and 1 <= primary[1] <= 31 and (y is None or _valid(y, *primary)):
            chosen = primary
            if a != b and 1 <= swapped[0] <= 12 and 1 <= swapped[1] <= 31 and (y is None or _valid(y, *swapped)):
                other = "MM/DD" if date_order == "DMY" else "DD/MM"
                warnings.append(Warn("ambiguous_day_month", f"'{m.group(0)}' could also be read as {other}."))
        elif 1 <= swapped[0] <= 12 and 1 <= swapped[1] <= 31 and (y is None or _valid(y, *swapped)):
            chosen = swapped
            warnings.append(Warn("ambiguous_day_month", f"'{m.group(0)}' is not valid as {date_order}; read the other way."))
        if chosen is None:
            continue
        d = _with_year(chosen[0], chosen[1], y, anchor, warnings, m.group(0))
        if d:
            found.append((m.start(), d))
            blank(m.span())

    for rx, day_i, month_i in ((_DAY_MONTH, 1, 2), (_MONTH_DAY, 2, 1)):
        for m in rx.finditer(masked):
            month = _MONTHS[m.group(month_i).lower()]
            d = _with_year(month, int(m.group(day_i)), int(m.group(3)) if m.group(3) else None, anchor, warnings, m.group(0))
            if d:
                found.append((m.start(), d))
                blank(m.span())

    for m in _RELATIVE_SIMPLE.finditer(masked):
        word = m.group(1).lower()
        offset = {"today": 0, "tonight": 0, "tomorrow": 1, "yesterday": -1, "day after tomorrow": 2}[word]
        found.append((m.start(), anchor + timedelta(days=offset)))
        warnings.append(Warn("relative_date_anchor", f"'{m.group(0)}' resolved against {anchor_type} ({anchor.isoformat()})."))
        blank(m.span())

    # A weekday next to an explicit date ("Mon 14/12/2026") is just a label, not a relative date.
    for m in [] if found else _RELATIVE_WEEKDAY.finditer(masked):
        target = _WEEKDAYS[m.group(2).lower()]
        qualifier = (m.group(1) or "").lower()
        delta = (target - anchor.weekday()) % 7
        if qualifier in ("next", "coming") and delta == 0:
            delta = 7
        found.append((m.start(), anchor + timedelta(days=delta)))
        warnings.append(Warn("relative_date_anchor", f"'{m.group(0).strip()}' resolved against {anchor_type} ({anchor.isoformat()})."))
        blank(m.span())

    found.sort(key=lambda p: p[0])
    return [d for _, d in found], masked


def _to_time(hour: str, minute: str | None, meridiem: str | None) -> time | None:
    h, mi = int(hour), int(minute) if minute else 0
    if mi > 59:
        return None
    if meridiem:
        if not 1 <= h <= 12:
            return None
        h = h % 12 + (12 if meridiem.lower().startswith("p") else 0)
    elif h > 23:
        return None
    return time(h, mi)


def _find_times(masked: str, warnings: list[Warn]) -> tuple[time | None, time | None]:
    m = _TIME_RANGE.search(masked)
    if m:
        h1, m1, p1, h2, m2, p2 = m.groups()
        # Each end needs minutes or a meridiem somewhere, otherwise "9-12" is too vague to trust.
        if (m2 or p2) or (m1 or p1):
            end = _to_time(h2, m2, p2)
            start = _to_time(h1, m1, p1)
            if p1 is None and p2 and end is not None:
                # "9:30 - 12:30 PM": borrow the end's meridiem, flip if that makes start >= end.
                start = _to_time(h1, m1, p2)
                if start is not None and end is not None and start >= end:
                    other = "am" if p2.lower().startswith("p") else "pm"
                    start = _to_time(h1, m1, other)
            if start and end:
                if end <= start:
                    warnings.append(Warn("conflicting_times", f"End time {end:%H:%M} is not after start {start:%H:%M}."))
                return start, end
    for m in _TIME_SINGLE.finditer(masked):
        h, mi, p = m.groups()
        if not (mi or p):
            continue  # a bare number is not a time
        t = _to_time(h, mi, p)
        if t:
            return t, None
    return None, None


def resolve(text: str, anchor: datetime, anchor_type: str = "received_at", date_order: str = "DMY") -> Resolved:
    """Resolve free text such as '12/12/2026 9:30 AM - 12:30 PM' or 'next Monday, 10 am'.

    `anchor` must be in the user's local timezone; relative and year-less dates resolve against it.
    """
    out = Resolved()
    dates, masked = _find_dates(text, anchor.date(), anchor_type, date_order, out.warnings)
    if dates:
        out.date = dates[0]
        if len(dates) > 1 and dates[1] >= dates[0]:
            out.end_date = dates[1]
    out.start_time, out.end_time = _find_times(masked, out.warnings)
    if out.date is None:
        out.warnings.append(Warn("missing_field", "No date found in the source text."))
    return out


def date_mentions(text: str) -> list[str]:
    """Distinct date expressions on a page, in order of appearance (e.g. '10 January 2027', '12/12/2026').

    Only explicit calendar dates count (not 'tomorrow'/weekday words). Two mentions that resolve to the
    same calendar date are one mention. Used to infer a record's date only when the page names exactly one.
    """
    probe = datetime(2026, 1, 1)
    spans: list[tuple[int, str]] = []
    for rx in (_NUMERIC, _DAY_MONTH, _MONTH_DAY):
        for m in rx.finditer(text):
            spans.append((m.start(), m.group(0)))
    seen: dict[date, str] = {}
    for _, s in sorted(spans):
        if re.search(r"\d", s) is None:
            continue
        r = resolve(s, probe)
        if r.date is not None and r.date not in seen:
            seen[r.date] = s.strip()
    return list(seen.values())


def to_record_fields(r: Resolved, tz: str, prefix: str = "start") -> dict[str, Any]:
    """Map a resolution to schema fields. prefix='start' fills start_*/end_*; 'due' fills due_*.

    A date without a time stays a date (is_all_day=True for events); a time is never invented.
    """
    zone = ZoneInfo(tz)
    fields: dict[str, Any]
    if prefix == "due":
        fields = {"due_at": None, "due_date": None}
        if r.date and r.start_time:
            fields["due_at"] = datetime.combine(r.date, r.start_time, tzinfo=zone).isoformat()
        elif r.date:
            fields["due_date"] = r.date.isoformat()
        return fields

    fields = {"start_at": None, "start_date": None, "end_at": None, "end_date": None, "is_all_day": False}
    if r.date and r.start_time:
        fields["start_at"] = datetime.combine(r.date, r.start_time, tzinfo=zone).isoformat()
        if r.end_time:
            end_day = r.date if r.end_date is None or r.end_time else r.end_date
            fields["end_at"] = datetime.combine(end_day, r.end_time, tzinfo=zone).isoformat()
    elif r.date:
        fields["start_date"] = r.date.isoformat()
        if r.end_date:
            fields["end_date"] = r.end_date.isoformat()
        fields["is_all_day"] = True
    return fields


def compare_with_model(r: Resolved, model_start: str | None) -> Warn | None:
    """Flag when the model's interpretation disagrees with the deterministic parse."""
    if r.date is None or not model_start:
        return None
    try:
        model_day = date.fromisoformat(model_start[:10])
    except ValueError:
        return Warn("model_parser_disagreement", f"Model returned an unparseable date '{model_start}'.")
    if model_day != r.date:
        return Warn("model_parser_disagreement", f"Model read {model_day.isoformat()} but the text parses to {r.date.isoformat()}.")
    return None
