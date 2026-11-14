import json

import httpx
import pytest

from app.document import MAX_TEXT_CHARS, page_from_text
from app.providers.cloudflare import CloudflareProvider


def test_blank_text_is_no_page():
    for t in (None, "", "   \n\t "):
        assert page_from_text(t) is None


def test_text_becomes_one_text_only_page_without_an_attachment():
    p = page_from_text("  Exam tomorrow at 10 AM in Room 204.  ")
    assert p is not None
    assert p.native_text == "Exam tomorrow at 10 AM in Room 204."
    assert p.image_png is None and p.attachment_id is None and p.page_number == 1


def test_very_long_text_is_bounded():
    assert len(page_from_text("x" * 500_000).native_text) == MAX_TEXT_CHARS


def test_a_text_message_flows_through_the_adapter_with_strict_grounding_and_no_image():
    """A WhatsApp message is native text: it goes to the TEXT model, and invented rows are dropped."""
    seen = {}
    reply = {"records": [
        {"record_type": "exam", "title": "Viva", "raw_date_text": "tomorrow at 10 AM", "evidence": [], "warnings": []},
        {"record_type": "exam", "title": "Viva", "raw_date_text": "25/12/2031 9 AM", "evidence": [], "warnings": []},  # invented
    ]}

    def handler(req):
        seen["body"] = json.loads(req.content)
        seen["url"] = str(req.url)
        return httpx.Response(200, json={"success": True, "errors": [], "result": {"response": json.dumps(reply), "usage": {"neurons": 3}}})

    provider = CloudflareProvider("a" * 32, "tok", client=httpx.Client(transport=httpx.MockTransport(handler)))
    res = provider.extract([page_from_text("Viva voce for the CN lab will be held tomorrow at 10 AM in Room 204.")], {}, "")
    assert "image" not in seen["body"] and "llama-3.3-70b" in seen["url"]
    assert [r["raw_date_text"] for r in res.records] == ["tomorrow at 10 AM"]  # the fabricated date was grounded away
    assert res.usage["dropped_ungrounded"] == 1
    # the date is real text on the "page", so verified evidence was attached
    assert any(e["field_name"] == "start_at" and "tomorrow at 10 AM" in e["quoted_text"] for e in res.records[0]["evidence"])
