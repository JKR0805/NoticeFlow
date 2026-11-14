"""Use the page's own text to repair what the model left out or cannot prove.

- verify_evidence: drop evidence quotes that are not on the page (the model may have invented them).
- backfill_dates: if a record has no date but the page names EXACTLY ONE calendar date, use that line.
  With several dates there is no safe way to choose, so nothing is guessed.
"""
from __future__ import annotations

import re
from difflib import SequenceMatcher
from typing import Any

from ..dates.resolve import date_mentions

DUE_TYPES = {"assignment", "task", "deadline"}
QUOTE_MATCH = 0.85  # share of the quote that must appear as one contiguous run (tolerates OCR slips)


def _squash(s: str) -> str:
    return re.sub(r"\s+", "", s.lower())


def quote_on_page(quote: str, page_text: str) -> bool:
    q, src = _squash(quote), _squash(page_text)
    if not q:
        return True
    if q in src:
        return True
    # One misread character splits a quote into two runs, so count ALL in-order matching runs (ignoring
    # 1-char noise), not just the longest one.
    blocks = SequenceMatcher(None, q, src, autojunk=False).get_matching_blocks()
    return sum(b.size for b in blocks if b.size >= 2) / len(q) >= QUOTE_MATCH


def verify_evidence(records: list[dict[str, Any]], page_text: str | None) -> tuple[list[dict[str, Any]], int]:
    """Remove evidence whose quoted_text is not on the page. Returns (records, removed_count)."""
    if not page_text or not page_text.strip():
        return records, 0
    removed = 0
    out = []
    for rec in records:
        keep = []
        for e in rec.get("evidence", []):
            quote = e.get("quoted_text")
            if quote and not quote_on_page(str(quote), page_text):
                removed += 1
                continue
            keep.append(e)
        out.append({**rec, "evidence": keep})
    return out, removed


def _line_with(page_text: str, mention: str) -> str:
    target = _squash(mention)
    for line in page_text.splitlines():
        if target in _squash(line):
            return re.sub(r"\s{2,}", " ", line).strip()[:140]
    return mention


def add_date_evidence(
    records: list[dict[str, Any]], page_text: str | None, page_number: int, attachment_id: str | None
) -> tuple[list[dict[str, Any]], int]:
    """If a record's date text (raw_date_text) is on the page but the model cited no evidence for the date,
    add verified evidence ourselves: the quote is a real line of the page, not the model's claim."""
    if not page_text or not page_text.strip():
        return records, 0
    added = 0
    out = []
    for rec in records:
        raw = rec.get("raw_date_text")
        field = "due_at" if rec.get("record_type") in DUE_TYPES else "start_at"
        date_fields = {"due_at", "due_date"} if field == "due_at" else {"start_at", "start_date", "end_at", "end_date"}
        has = any(e.get("field_name") in date_fields for e in rec.get("evidence", []))
        if raw and not has and quote_on_page(str(raw), page_text):
            line = _line_with(page_text, str(raw)[:40])
            evidence = {"field_name": field, "page": page_number, "quoted_text": line}
            if attachment_id:
                evidence["attachment_id"] = attachment_id
            out.append({**rec, "evidence": [*rec.get("evidence", []), evidence]})
            added += 1
        else:
            out.append(rec)
    return out, added


def backfill_dates(
    records: list[dict[str, Any]], page_text: str | None, page_number: int, attachment_id: str | None
) -> tuple[list[dict[str, Any]], int]:
    """Fill a missing raw_date_text from the page when it names exactly one date. Returns (records, filled)."""
    if not page_text or not page_text.strip():
        return records, 0
    mentions = date_mentions(page_text)
    if len(mentions) != 1:
        return records, 0
    line = _line_with(page_text, mentions[0])
    filled = 0
    out = []
    for rec in records:
        if rec.get("raw_date_text") or rec.get("record_type") == "announcement":
            out.append(rec)
            continue
        field = "due_at" if rec.get("record_type") in DUE_TYPES else "start_at"
        evidence = {"field_name": field, "page": page_number, "quoted_text": line}
        if attachment_id:
            evidence["attachment_id"] = attachment_id
        out.append({
            **rec,
            "raw_date_text": line,
            "evidence": [*rec.get("evidence", []), evidence],
            "warnings": [*rec.get("warnings", []), {
                "code": "date_inferred_from_page", "field_name": field,
                "message": "The model gave no date; this is the only date on the page. Check it.",
            }],
        })
        filled += 1
    return out, filled
