"""Scoring for the golden set (plan §17). Pure functions, no I/O.

An expected record is matched to a produced record by title (case-insensitive, either contains the
other) and, when the expected record names a branch, by branch. Dates are compared as LOCAL calendar
dates in the record's timezone, which is what a student sees.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo


@dataclass
class Score:
    expected: int = 0
    got: int = 0
    matched: int = 0
    date_ok: int = 0
    branch_ok: int = 0
    forbidden: int = 0  # produced records of a type that must not appear (e.g. an exam from an assignment)
    extra: int = 0      # produced records that match nothing expected
    warnings_expected: int = 0
    warnings_ok: int = 0
    problems: list[str] = field(default_factory=list)

    @property
    def recall(self) -> float:
        return self.matched / self.expected if self.expected else 1.0

    @property
    def precision(self) -> float:
        return self.matched / self.got if self.got else (1.0 if not self.expected else 0.0)

    @property
    def date_accuracy(self) -> float:
        return self.date_ok / self.matched if self.matched else 0.0

    @property
    def branch_accuracy(self) -> float:
        return self.branch_ok / self.matched if self.matched else 0.0


def local_date(rec: dict[str, Any], tz_default: str = "Asia/Kolkata") -> str | None:
    """The record's main date as YYYY-MM-DD: deadline for tasks, otherwise the event start."""
    tz = ZoneInfo(rec.get("timezone") or tz_default)
    for at_key, date_key in (("due_at", "due_date"), ("start_at", "start_date")):
        if rec.get(date_key):
            return str(rec[date_key])
        if rec.get(at_key):
            return datetime.fromisoformat(str(rec[at_key])).astimezone(tz).date().isoformat()
    return None


def _expected_date(e: dict[str, Any]) -> str | None:
    return e.get("start_date_expected") or e.get("due_date_expected")


def _title_match(a: str, b: str) -> bool:
    a, b = a.strip().lower(), b.strip().lower()
    return bool(a) and bool(b) and (a in b or b in a)


def _branch(rec: dict[str, Any]) -> str | None:
    b = (rec.get("applies_to") or {}).get("branch")
    return str(b).strip().lower() if b else None


def _type_ok(e: dict[str, Any], g: dict[str, Any]) -> bool:
    """`record_type` in an expectation is a string or a list of acceptable types; absent = any."""
    want = e.get("record_type")
    if not want:
        return True
    return g.get("record_type") in ([want] if isinstance(want, str) else want)


def score_records(
    expected: list[dict[str, Any]],
    got: list[dict[str, Any]],
    forbidden_types: set[str] | None = None,
    ignore_types: set[str] | None = None,
) -> Score:
    """`ignore_types`: produced records of these types are neither rewarded nor penalised (e.g. a harmless
    announcement from an irrelevant notice). `forbidden_types` are counted from ALL produced records."""
    all_got = got
    got = [g for g in got if g.get("record_type") not in (ignore_types or set())]
    s = Score(expected=len(expected), got=len(got))
    unused = list(range(len(got)))
    for e in expected:
        want_branch = _branch(e)
        title_hits = [i for i in unused if _title_match(str(e.get("title", "")), str(got[i].get("title", ""))) and _type_ok(e, got[i])]
        pick = next((i for i in title_hits if want_branch is None or _branch(got[i]) == want_branch), None)
        if pick is None and title_hits:  # title-only match so a wrong branch is reported as such, not as a miss
            pick = title_hits[0]
        if pick is None:
            s.problems.append(f"missing: {e.get('title')} ({want_branch or 'any branch'})")
            continue
        unused.remove(pick)
        g = got[pick]
        s.matched += 1
        if want_branch is None or _branch(g) == want_branch:
            s.branch_ok += 1
        else:
            s.problems.append(f"wrong branch for {e.get('title')}: {_branch(g)} != {want_branch}")
        want_date = _expected_date(e)
        if want_date is None or local_date(g) == want_date:
            s.date_ok += 1
        else:
            s.problems.append(f"wrong date for {e.get('title')}: {local_date(g)} != {want_date}")
        have = {w.get("code") for w in g.get("warnings", [])}
        for code in e.get("warning_codes", []):
            s.warnings_expected += 1
            if code in have:
                s.warnings_ok += 1
            else:
                s.problems.append(f"missing warning '{code}' on {e.get('title')}")
    s.extra = len(unused)
    for i in unused:
        s.problems.append(f"unexpected record: {got[i].get('record_type')} '{got[i].get('title')}'")
    if forbidden_types:
        s.forbidden = sum(1 for g in all_got if g.get("record_type") in forbidden_types)
    return s
