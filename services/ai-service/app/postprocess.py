"""Post-process raw provider records before they leave the worker (plan §10 step 8, §12).

- Dates are re-derived from the model's `raw_date_text` by the deterministic resolver; the model's
  own date fields are only kept when the text cannot be parsed, and then with a warning.
- Important dates without source evidence are flagged.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from .dates import Warn, compare_with_model, resolve, to_record_fields

DUE_TYPES = {"assignment", "task", "deadline"}


def _add(warnings: list[dict[str, Any]], w: Warn, field_name: str | None = None) -> None:
    entry = {"code": w.code, "message": w.message, "field_name": field_name}
    if not any(e["code"] == entry["code"] and e["message"] == entry["message"] for e in warnings):
        warnings.append(entry)


def apply_date_resolution(
    record: dict[str, Any],
    anchor: datetime,
    anchor_type: str,
    tz: str,
    date_order: str,
) -> dict[str, Any]:
    """Return a copy of `record` with deterministic dates, warnings and anchor filled in."""
    rec = dict(record)
    warnings = [dict(w) for w in rec.get("warnings") or []]
    rec["timezone"] = rec.get("timezone") or tz
    local_anchor = anchor.astimezone(ZoneInfo(rec["timezone"]))
    rec["date_anchor"] = {"type": anchor_type, "value": local_anchor.isoformat()}

    is_due = rec.get("record_type") in DUE_TYPES
    prefix = "due" if is_due else "start"
    model_value = rec.get("due_at") or rec.get("due_date") if is_due else rec.get("start_at") or rec.get("start_date")
    raw = rec.get("raw_date_text")

    if raw:
        resolved = resolve(raw, local_anchor, anchor_type, date_order)
        for w in resolved.warnings:
            _add(warnings, w, f"{prefix}_date" if is_due else "start_at")
        if resolved.date is not None:
            fields = to_record_fields(resolved, rec["timezone"], prefix)
            rec.update(fields)
            if is_due:
                rec["is_all_day"] = False
            disagreement = compare_with_model(resolved, model_value)
            if disagreement:
                _add(warnings, disagreement, "due_at" if is_due else "start_at")
        elif model_value:
            _add(warnings, Warn("model_parser_disagreement", "Date came from the model only; the source text could not be parsed."))
    elif model_value:
        _add(warnings, Warn("model_parser_disagreement", "Date came from the model with no raw date text to verify it."))

    has_date = any(rec.get(k) for k in ("start_at", "start_date", "due_at", "due_date"))
    if not has_date and rec.get("record_type") != "announcement":
        # An exam/assignment/opportunity with no date is almost certainly a miss: make the reviewer look.
        _add(warnings, Warn("missing_field", "No date was found for this record."), "due_at" if is_due else "start_at")
    if has_date:
        date_fields = {"due_at", "due_date"} if is_due else {"start_at", "start_date", "end_at", "end_date"}
        covered = {e.get("field_name") for e in rec.get("evidence") or []}
        if not covered & date_fields:
            _add(warnings, Warn("missing_field", "No source evidence recorded for the date."), "due_at" if is_due else "start_at")

    rec["warnings"] = warnings
    return rec
