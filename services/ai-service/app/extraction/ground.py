"""Grounding: reject or flag model output that is not supported by the source text.

Small models fabricate rows (live test: an 8B model turned a 4-row timetable into 12 records with
invented subjects and dates). Whenever a page has text, a record's date text must occur in it.

Two source qualities:
- strict (a PDF's native text layer): exact. A missing date is fabrication -> drop.
- lenient (local OCR): OCR drops spaces and misreads characters, so one miss is not proof. A record is
  dropped only if BOTH its date and its title are absent; otherwise it is kept with a warning.
"""
from __future__ import annotations

import re
from typing import Any

_NUMERIC_DATE = re.compile(r"\d{1,2}\s*[/\-.]\s*\d{1,2}(?:\s*[/\-.]\s*\d{2,4})?")
_TOKEN = re.compile(r"[a-z]{3,}|\d+")
_STOP = {"and", "the", "for", "with", "marks", "mark", "exam", "examination"}
TITLE_MIN_OVERLAP = 0.6  # below this: keep, but warn
TITLE_DROP_BELOW = 0.34  # below this: fabricated, drop (strict) / suspicious (lenient)


def _squash(s: str) -> str:
    return re.sub(r"\s+", "", s.lower())


def _tokens(s: str) -> set[str]:
    return set(_TOKEN.findall(s.lower()))


def date_is_grounded(raw_date_text: str, source_text: str) -> bool:
    src_squashed = _squash(source_text)
    numeric_dates = _NUMERIC_DATE.findall(raw_date_text)
    if numeric_dates:
        return all(_squash(d) in src_squashed for d in numeric_dates)
    # Textual dates ("12 December 2026"): every word and number must appear in the source (spaces ignored).
    wanted = {t for t in _tokens(raw_date_text) if t not in {"am", "pm"}}
    have = _tokens(source_text)
    # Numbers must match as whole numbers ("6" must not match inside "2026"); words ignore spaces (OCR).
    return bool(wanted) and all((t in have) if t.isdigit() else (t in src_squashed) for t in wanted)


def title_overlap(title: str, source_text: str) -> float:
    """Share of the title's words found in the source. Whitespace-insensitive: OCR often glues words
    together ("DatabaseManagementSystems"), so a word counts if it appears anywhere in the squashed text."""
    words = {t for t in _tokens(title) if t not in _STOP and not t.isdigit()}
    if not words:
        return 1.0
    squashed = _squash(source_text)
    return sum(1 for w in words if w in squashed) / len(words)


def _warn(rec: dict[str, Any], field: str, message: str) -> dict[str, Any]:
    return {**rec, "warnings": [*rec.get("warnings", []), {"code": "not_found_in_source", "field_name": field, "message": message}]}


def ground_records(
    records: list[dict[str, Any]], source_text: str | None, strict: bool = True
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Return (kept, dropped). Without source text nothing can be checked, so records pass through
    (duplicates are still removed). `strict`: True for a native text layer, False for OCR text."""
    kept: list[dict[str, Any]] = []
    dropped: list[dict[str, str]] = []
    seen: set[tuple] = set()
    for rec in records:
        applies = rec.get("applies_to") or {}
        key = (
            rec.get("record_type"), str(rec.get("title", "")).strip().lower(), _squash(str(rec.get("raw_date_text", ""))),
            str(applies.get("branch", "")).lower(), str(applies.get("section", "")).lower(),
        )
        if key in seen:
            dropped.append({"title": str(rec.get("title", ""))[:80], "reason": "duplicate"})
            continue
        seen.add(key)

        if source_text and source_text.strip():
            title = str(rec.get("title", ""))
            raw_date = rec.get("raw_date_text")
            date_missing = bool(raw_date) and not date_is_grounded(str(raw_date), source_text)
            overlap = title_overlap(title, source_text)
            title_missing = overlap < TITLE_DROP_BELOW

            if strict:
                if date_missing:
                    dropped.append({"title": title[:80], "reason": f"date '{str(raw_date)[:40]}' not in source"})
                    continue
                if title_missing:
                    dropped.append({"title": title[:80], "reason": "title not in source"})
                    continue
            else:
                if date_missing and title_missing:
                    dropped.append({"title": title[:80], "reason": "neither date nor title found in OCR text"})
                    continue
                if date_missing:
                    rec = _warn(rec, "raw_date_text", "The date was not found in the OCR text of the page; check it.")
            if overlap < TITLE_MIN_OVERLAP:
                rec = _warn(rec, "title", "The title does not clearly appear in the source text; check it.")
        kept.append(rec)
    return kept, dropped
