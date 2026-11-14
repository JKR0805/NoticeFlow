"""The worker's output must satisfy the canonical JSON Schemas in packages/schemas (what Node's Ajv enforces).

Pydantic models are generated from those schemas but do not guarantee conformance by themselves:
a regression where unset optional fields were dumped as null passed Pydantic yet was rejected by Node.
"""
import json
import uuid
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

from app.pipeline import build_complete_message, failure_message
from app.postprocess import apply_date_resolution
from app.providers.stub import StubProvider
from app.schemas_generated.extraction_result import NoticeRecordDraft  # the class the pipeline uses
from app.schemas_generated.job import JobMessage

SCHEMAS = Path(__file__).resolve().parents[3] / "packages" / "schemas"
ANCHOR = datetime(2026, 11, 20, 18, 4, tzinfo=ZoneInfo("Asia/Kolkata"))


def load(name: str) -> dict:
    return json.loads((SCHEMAS / name).read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def result_validator() -> Draft202012Validator:
    record = load("notice-record.schema.json")
    registry = Registry().with_resource(record["$id"], Resource.from_contents(record))
    return Draft202012Validator(load("extraction-result.schema.json"), registry=registry, format_checker=FormatChecker())


def make_job() -> JobMessage:
    return JobMessage.model_validate(
        {"job_id": str(uuid.uuid4()), "source_id": str(uuid.uuid4()), "user_id": str(uuid.uuid4()),
         "job_type": "PROCESS_SOURCE", "schema_version": "1.1"}
    )


def assert_valid(validator: Draft202012Validator, payload: dict) -> None:
    errors = [f"{'/'.join(map(str, e.absolute_path))}: {e.message}" for e in validator.iter_errors(payload)]
    assert not errors, errors


def test_complete_message_with_sample_record_matches_schema(result_validator):
    raw = StubProvider(emit_sample=True).extract([], {}, "").records
    records = [
        NoticeRecordDraft.model_validate(apply_date_resolution(r, ANCHOR, "received_at", "Asia/Kolkata", "DMY"))
        for r in raw
    ]
    payload = build_complete_message(make_job(), uuid.uuid4(), records)
    assert payload["records"], "sample record should be present"
    assert_valid(result_validator, payload)
    assert "preselected" not in payload["records"][0]  # unset optionals are absent, never null


def test_empty_complete_message_matches_schema(result_validator):
    assert_valid(result_validator, build_complete_message(make_job(), uuid.uuid4(), []))


@pytest.mark.parametrize("status", ["failed", "waiting_quota"])
def test_failure_messages_match_schema(result_validator, status):
    assert_valid(result_validator, failure_message(make_job(), status, "boom", retry_after_seconds=60))
    assert_valid(result_validator, failure_message(make_job(), status, "boom"))
