import io

import pytest
from PIL import Image

from app.errors import ModelOutputError, PermanentFailure
from app.extraction.parse import normalize_record, parse_model_output, validate_records
from app.image.preprocess import prepare_image
from app.pipeline import check_budget
from app.providers.base import QuotaExhausted


class FakeProvider:
    name = "cloudflare"
    model = "m"

    def __init__(self, budget):
        self.daily_neuron_budget = budget


class FakeConn:
    def __init__(self, used):
        self.used = used

    def execute(self, *_a, **_k):
        return self

    def fetchone(self):
        return (self.used,)


def test_parse_variants():
    assert parse_model_output('{"records": []}') == []
    assert parse_model_output('Here you go:\n```json\n{"records":[{"a":1}]}\n```') == [{"a": 1}]
    assert parse_model_output('[{"a": 1}]') == [{"a": 1}]


def test_parse_tolerates_trailing_text_and_multiple_blocks():
    # Regression: real Llama output "valid JSON followed by more content" failed with "Extra data".
    assert parse_model_output('{"records": [{"a": 1}]}\n\nNote: these are the exams.') == [{"a": 1}]
    assert parse_model_output('{"records": [{"a": 1}]}\n{"records": [{"b": 2}]}') == [{"a": 1}, {"b": 2}]
    bare = '{"record_type": "exam", "title": "A"}\n{"record_type": "exam", "title": "B"}'
    assert [r["title"] for r in parse_model_output(bare)] == ["A", "B"]
    assert parse_model_output('Rows [see below] {"records": [{"a": 1}]}') == [{"a": 1}]


@pytest.mark.parametrize("text", ["", "no json here", '{"records": "x"}', '{"records": [1]}', '{"records": [}'])
def test_parse_rejects_garbage(text):
    with pytest.raises(ModelOutputError):
        parse_model_output(text)


def test_normalize_drops_unknown_keys_nulls_and_model_ids():
    rec = normalize_record(
        {"record_type": "exam", "title": "T", "bogus": 1, "location": None, "description": "",
         "evidence": [{"field_name": "start_at", "attachment_id": "forged", "page": None, "quoted_text": "q"}]},
        page_number=3, default_timezone="Asia/Kolkata",
    )
    assert "bogus" not in rec and "location" not in rec and "description" not in rec
    assert rec["evidence"] == [{"field_name": "start_at", "quoted_text": "q", "page": 3}]  # forged id removed, page filled


def test_normalize_drops_invalid_model_dates_instead_of_failing():
    rec = normalize_record(
        {"record_type": "exam", "title": "T", "start_at": "next week", "due_date": "31/12/2026", "end_at": "2026-12-12T10:00:00"},
        1, "Asia/Kolkata",
    )
    assert not any(k in rec for k in ("start_at", "due_date", "end_at"))  # unparseable or naive: advisory only
    assert normalize_record({"record_type": "exam", "title": "T", "start_at": "2026-12-12T09:30:00+05:30"}, 1, "UTC")["start_at"]


def test_validate_records_rejects_bad_record_type():
    with pytest.raises(ModelOutputError):
        validate_records([{"record_type": "party", "title": "T"}], 1, "Asia/Kolkata")


# ---- image preprocessing

def make_image(size, mode="RGB", fmt="PNG"):
    buf = io.BytesIO()
    Image.new(mode, size, "white").save(buf, format=fmt)
    return buf.getvalue()


def test_large_image_is_downscaled_to_jpeg():
    out = prepare_image(make_image((4000, 3000)))
    img = Image.open(io.BytesIO(out))
    assert img.format == "JPEG" and max(img.size) == 1600


def test_small_image_keeps_size_and_transparency_is_flattened():
    out = prepare_image(make_image((200, 100), mode="RGBA"))
    img = Image.open(io.BytesIO(out))
    assert img.size == (200, 100) and img.mode == "RGB"


def test_undecodable_image_is_a_permanent_failure():
    with pytest.raises(PermanentFailure):
        prepare_image(b"\x89PNG\r\n\x1a\n not really")


# ---- budget guard

def test_budget_allows_when_under_limit_and_blocks_when_over():
    check_budget(FakeConn(100), FakeProvider(8000))
    with pytest.raises(QuotaExhausted) as e:
        check_budget(FakeConn(8000), FakeProvider(8000))
    assert e.value.retry_after_seconds >= 60


def test_budget_ignored_for_providers_without_one():
    class NoBudget:
        name = "stub"
        model = "s"

    check_budget(FakeConn(10**9), NoBudget())
