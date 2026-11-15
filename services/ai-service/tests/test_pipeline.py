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


# ---- voice notes through the pipeline (fake database + fake Node, no network)

from datetime import datetime, timezone  # noqa: E402
from types import SimpleNamespace  # noqa: E402

from app.errors import PermanentFailure  # noqa: E402
from app.node_client import FetchedFile  # noqa: E402
from app.pipeline import extract  # noqa: E402
from app.providers.base import ProviderResult  # noqa: E402


class _Cur:
    def __init__(self, rows):
        self._rows = rows

    def fetchall(self):
        return self._rows

    def fetchone(self):
        return self._rows[0] if self._rows else None


class _Conn:
    """Answers only the two queries extract() makes: the source's attachments and the source row."""

    def __init__(self, attachment_ids, body_text=None):
        self._ids = attachment_ids
        self._body = body_text

    def execute(self, sql, params=None):
        if "from attachments" in sql:
            return _Cur([(i,) for i in self._ids])
        return _Cur([(datetime(2026, 12, 1, tzinfo=timezone.utc), None, self._body)])


class _Node:
    def __init__(self, mime, data=b"OggS-voice"):
        self._file = FetchedFile(data=data, mime_type=mime, sha256="x")

    def fetch_attachment(self, attachment_id):
        return self._file


class _SpyProvider:
    name = "spy"
    model = "spy-0"

    def __init__(self, transcript="the DBMS viva is on 12 December at 10 AM"):
        self.transcript = transcript
        self.pages = None
        self.transcribed = 0

    def transcribe(self, audio):
        self.transcribed += 1
        return self.transcript, {"neurons": 5}

    def extract(self, pages, schema, instructions):
        self.pages = pages
        return ProviderResult(records=[], usage={"requests": 1, "neurons": 2.0}, raw_output={})


_SETTINGS = SimpleNamespace(max_ai_pages=10, pdf_vision="always", ocr_enabled=False, default_timezone="Asia/Kolkata", date_order="DMY")


def _run(attachment_ids, mime, provider, body_text=None):
    return extract(_Conn(attachment_ids, body_text), make_job(), _Node(mime), provider, _SETTINGS)


def test_a_voice_note_is_transcribed_and_extracted_as_a_text_page_citing_the_attachment():
    provider = _SpyProvider()
    ex = _run(["att-1"], "audio/ogg", provider)
    assert provider.transcribed == 1
    (page,) = provider.pages
    assert page.native_text == "the DBMS viva is on 12 December at 10 AM" and page.image_png is None and page.attachment_id == "att-1"
    # transcription cost is added to the run's usage, and counted
    assert ex.provider_result.usage["neurons"] == 7.0 and ex.provider_result.usage["requests"] == 2
    assert ex.provider_result.usage["transcriptions"] == 1


def test_a_silent_voice_note_fails_permanently_with_a_reason():
    with pytest.raises(PermanentFailure, match="no speech"):
        _run(["att-1"], "audio/ogg", _SpyProvider(transcript="   "))


def test_non_audio_attachments_never_reach_the_speech_model():
    provider = _SpyProvider()
    with pytest.raises(PermanentFailure):  # not a real image: stops in image handling, before any model call
        _run(["att-1"], "image/png", provider)
    assert provider.transcribed == 0


# ---- the sender's caption travels with the file as a note

def test_a_caption_is_passed_as_a_note_on_the_files_first_page_only():
    provider = _SpyProvider()
    _run(["att-1"], "audio/ogg", provider, body_text="  This is for CSE sem 5  ")  # any attachment path; audio keeps the test offline
    assert provider.pages[0].note == "This is for CSE sem 5"
    assert len(provider.pages) == 1


def test_no_note_without_a_caption_or_for_a_blank_one():
    for caption in (None, "", "   "):
        provider = _SpyProvider()
        _run(["att-1"], "audio/ogg", provider, body_text=caption)
        assert provider.pages[0].note is None


def test_a_caption_is_bounded():
    provider = _SpyProvider()
    _run(["att-1"], "audio/ogg", provider, body_text="x" * 50_000)
    assert len(provider.pages[0].note) == 1000


def test_a_text_only_message_is_still_the_document_not_a_note():
    provider = _SpyProvider()
    _run([], "audio/ogg", provider, body_text="Viva tomorrow at 10 AM")
    (page,) = provider.pages
    assert page.native_text == "Viva tomorrow at 10 AM" and page.note is None
