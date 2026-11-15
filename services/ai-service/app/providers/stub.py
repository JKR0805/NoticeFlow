"""Stub provider for development. Calls no external service.

By default it returns no records (M1 round-trip). With emit_sample=True it returns one deliberately
imperfect exam record so the post-processing and persistence paths can be exercised end to end.
"""
from typing import Any

from .base import PageInput, ProviderResult


class StubProvider:
    name = "stub"
    model = "stub-0"

    def __init__(self, emit_sample: bool = False):
        self._emit_sample = emit_sample
        self.usage: dict[str, Any] = {}  # the stub spends nothing

    def begin_job(self) -> None:
        pass

    def transcribe(self, audio: bytes) -> tuple[str, dict[str, Any]]:
        return "stub transcript", {}

    def extract(self, pages: list[PageInput], schema: dict[str, Any], instructions: str) -> ProviderResult:
        records: list[dict[str, Any]] = []
        if self._emit_sample:
            records.append(
                {
                    "record_type": "exam",
                    "title": "Database Management Systems",
                    "subject_or_course": "DBMS",
                    "applies_to": {"branch": "CSE", "section": None, "semester": 5},
                    "raw_date_text": "12/12/2026 9:30 AM - 12:30 PM",
                    "start_at": "2026-12-05T09:30:00+05:30",  # wrong on purpose: the resolver must override it
                    "timezone": "Asia/Kolkata",
                    "is_all_day": False,
                    "instructions": [],
                    "evidence": [{"field_name": "start_at", "page": 1, "table_row": 4, "quoted_text": "DBMS 12/12/2026 9:30 AM"}],
                    "warnings": [],
                }
            )
        return ProviderResult(records=records, usage={"pages": len(pages)}, raw_output={"stub": True, "records": len(records)})
