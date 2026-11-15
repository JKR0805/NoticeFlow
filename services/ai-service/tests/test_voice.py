import json

import httpx
import pytest

from app.document import MAX_TEXT_CHARS, page_from_transcript
from app.errors import PermanentFailure
from app.providers.cloudflare import CloudflareProvider


def _provider(handler):
    return CloudflareProvider("a" * 32, "tok", client=httpx.Client(transport=httpx.MockTransport(handler)))


def test_transcript_becomes_a_text_page_that_cites_the_voice_attachment():
    p = page_from_transcript("  Remind me the DBMS viva is on 12 December at 10 AM  ", "att-1")
    assert p.native_text == "Remind me the DBMS viva is on 12 December at 10 AM"
    assert p.attachment_id == "att-1" and p.image_png is None and p.page_number == 1


def test_silence_is_a_permanent_failure_with_a_readable_reason():
    for t in ("", "  \n "):
        with pytest.raises(PermanentFailure, match="no speech"):
            page_from_transcript(t, "att-1")


def test_a_very_long_transcript_is_bounded():
    assert len(page_from_transcript("x" * 500_000, "a").native_text) == MAX_TEXT_CHARS


def test_whisper_call_sends_base64_audio_to_the_speech_model_and_returns_text():
    seen = {}

    def handler(req):
        seen["url"] = str(req.url)
        seen["body"] = json.loads(req.content)
        return httpx.Response(200, json={"success": True, "errors": [], "result": {"text": " hello there "}})

    text, usage = _provider(handler).transcribe(b"OggS-fake-audio")
    assert text == "hello there"
    assert "whisper-large-v3-turbo" in seen["url"]
    assert seen["body"] == {"audio": "T2dnUy1mYWtlLWF1ZGlv"}  # base64 of the bytes, nothing else
    assert usage == {}


def test_a_transcription_without_text_is_an_error_not_an_empty_success():
    from app.errors import ModelOutputError

    handler = lambda req: httpx.Response(200, json={"success": True, "errors": [], "result": {"unexpected": 1}})  # noqa: E731
    with pytest.raises(ModelOutputError):
        _provider(handler).transcribe(b"OggS")


def test_quota_exhaustion_while_transcribing_is_reported_like_any_other_call():
    from app.providers.base import QuotaExhausted

    handler = lambda req: httpx.Response(429, headers={"retry-after": "60"}, json={})  # noqa: E731
    with pytest.raises(QuotaExhausted):
        _provider(handler).transcribe(b"OggS")


def test_errors_never_contain_the_token_or_url():
    handler = lambda req: httpx.Response(500, json={"success": False, "errors": [{"message": "boom"}]})  # noqa: E731
    with pytest.raises(Exception) as e:
        _provider(handler).transcribe(b"OggS")
    assert "tok" not in str(e.value) and "api.cloudflare.com" not in str(e.value)
