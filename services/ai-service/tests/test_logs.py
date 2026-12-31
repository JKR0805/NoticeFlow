import json
import logging

from app import logs


def line(capture, **kw):
    record = logging.LogRecord("x", logging.INFO, "f", 1, "hello %s", ("w",), None)
    record.__dict__.update(kw)
    return json.loads(logs.JsonFormatter().format(record))


def test_lines_are_json_with_context_and_stage_fields():
    with logs.context(request_id="r1", job_id="j1", notice_id=None):
        entry = line(None, stage="ocr", duration_ms=12, outcome="ok")
    assert entry["msg"] == "hello w" and entry["service"] == "ai-worker" and entry["level"] == "info"
    assert (entry["request_id"], entry["job_id"], entry["stage"], entry["duration_ms"]) == ("r1", "j1", "ocr", 12)
    assert "notice_id" not in entry
    assert "request_id" not in line(None)  # the context does not leak into the next job


def test_exceptions_log_the_type_and_place_but_never_the_message():
    try:
        raise ValueError("secret document text")
    except ValueError as err:
        entry = line(None, exc_info=(type(err), err, err.__traceback__))
    assert entry["error"] == "ValueError" and entry["trace"]
    assert "secret document text" not in json.dumps(entry)
