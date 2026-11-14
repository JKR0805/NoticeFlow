import uuid

import pytest
from pydantic import ValidationError

from app.pipeline import failure_message
from app.providers.base import PageInput
from app.providers.stub import StubProvider
from app.schemas_generated.extraction_result import ExtractionResultMessage
from app.schemas_generated.job import JobMessage


def make_job() -> JobMessage:
    return JobMessage.model_validate(
        {
            "job_id": str(uuid.uuid4()),
            "source_id": str(uuid.uuid4()),
            "user_id": str(uuid.uuid4()),
            "job_type": "PROCESS_SOURCE",
            "schema_version": "1.1",
        }
    )


def test_stub_provider_returns_no_records():
    result = StubProvider().extract([PageInput(page_number=1)], {}, "")
    assert result.records == []


def test_job_message_rejects_wrong_schema_version():
    with pytest.raises(ValidationError):
        JobMessage.model_validate({**make_job().model_dump(mode="json"), "schema_version": "0.9"})


def test_failure_message_roundtrips_through_schema():
    job = make_job()
    payload = failure_message(job, "waiting_quota", "quota", retry_after_seconds=600)
    parsed = ExtractionResultMessage.model_validate(payload)
    assert parsed.status.value == "waiting_quota"
    assert parsed.retry_after_seconds == 600
    assert parsed.records == []
