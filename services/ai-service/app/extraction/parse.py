"""Turn raw model text into validated record dicts."""
from __future__ import annotations

import json
import re
from datetime import date, datetime
from typing import Any

from pydantic import ValidationError

from ..errors import ModelOutputError
from ..schemas_generated.extraction_result import NoticeRecordDraft

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)
_ALLOWED = set(NoticeRecordDraft.model_fields)


def parse_model_output(text: str) -> list[dict[str, Any]]:
    """Extract the JSON object from a model reply (tolerates code fences and surrounding prose)."""
    cleaned = _FENCE.sub("", text.strip())
    # Small models often add trailing text or emit several JSON blocks. Decode every top-level JSON value
    # (raw_decode ignores what follows each one) and collect the records from all of them.
    decoder = json.JSONDecoder()
    records: list[Any] = []
    found = False
    pos = 0
    first_error: json.JSONDecodeError | None = None
    while True:
        starts = [i for i in (cleaned.find("{", pos), cleaned.find("[", pos)) if i != -1]
        if not starts:
            break
        start = min(starts)
        try:
            value, consumed = decoder.raw_decode(cleaned[start:])
        except json.JSONDecodeError as err:
            first_error = first_error or err
            pos = start + 1  # skip a stray bracket in prose and keep looking
            continue
        pos = start + consumed
        if isinstance(value, dict) and isinstance(value.get("records"), list):
            records.extend(value["records"])
            found = True
        elif isinstance(value, dict) and "record_type" in value:
            records.append(value)  # a bare record
            found = True
        elif isinstance(value, list) and all(isinstance(v, dict) for v in value):
            records.extend(value)
            found = True
    if not found:
        if first_error is not None:
            raise ModelOutputError(f"model output is not valid JSON: {first_error}") from first_error
        raise ModelOutputError("no JSON object with records found in model output")
    if not all(isinstance(r, dict) for r in records):
        raise ModelOutputError("every record must be a JSON object")
    return records


def normalize_record(
    raw: dict[str, Any], page_number: int, default_timezone: str, attachment_id: str | None = None
) -> dict[str, Any]:
    """Drop unknown keys and nulls, fill required defaults. Never invents content or dates."""
    rec = {k: v for k, v in raw.items() if k in _ALLOWED and v is not None and v != ""}
    rec.setdefault("timezone", default_timezone)
    rec.setdefault("is_all_day", False)
    instructions = rec.get("instructions")
    rec["instructions"] = [str(i) for i in instructions] if isinstance(instructions, list) else []
    warnings = rec.get("warnings")
    rec["warnings"] = [w for w in warnings if isinstance(w, dict) and "code" in w] if isinstance(warnings, list) else []
    evidence = rec.get("evidence")
    cleaned_evidence: list[dict[str, Any]] = []
    if isinstance(evidence, list):
        for e in evidence:
            if isinstance(e, dict) and e.get("field_name"):
                e = {k: v for k, v in e.items() if v is not None and k != "attachment_id"}  # never trust a model-supplied id
                e.setdefault("page", page_number)
                if attachment_id:
                    e["attachment_id"] = attachment_id  # assigned by us from the page's real source
                cleaned_evidence.append(e)
    rec["evidence"] = cleaned_evidence
    if isinstance(rec.get("applies_to"), dict):
        rec["applies_to"] = {k: v for k, v in rec["applies_to"].items() if k in ("branch", "section", "semester") and v is not None}
    else:
        rec.pop("applies_to", None)
    # The model's own timestamps are advisory (used only to flag disagreement with the deterministic parse;
    # date-only values stay dates). Drop anything that is not valid ISO rather than fail the whole record.
    for key, parser in (
        ("start_at", datetime.fromisoformat), ("end_at", datetime.fromisoformat), ("due_at", datetime.fromisoformat),
        ("start_date", date.fromisoformat), ("end_date", date.fromisoformat), ("due_date", date.fromisoformat),
    ):
        if key in rec:
            try:
                if not isinstance(rec[key], str):
                    raise ValueError
                parsed = parser(rec[key])
                if isinstance(parsed, datetime) and parsed.tzinfo is None:
                    raise ValueError("timezone required")
            except ValueError:
                del rec[key]
    return rec


def validate_records(
    raw_records: list[dict[str, Any]], page_number: int, default_timezone: str, attachment_id: str | None = None
) -> list[dict[str, Any]]:
    """Normalise and validate every record; raise ModelOutputError describing the first problem."""
    out: list[dict[str, Any]] = []
    for i, raw in enumerate(raw_records):
        rec = normalize_record(raw, page_number, default_timezone, attachment_id)
        try:
            NoticeRecordDraft.model_validate(rec)
        except ValidationError as err:
            first = err.errors()[0]
            raise ModelOutputError(f"record {i}: {'/'.join(map(str, first['loc']))}: {first['msg']}") from err
        out.append(rec)
    return out
