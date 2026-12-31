"""One JSON object per log line, with the same field names as the Node API, so a notice can be traced across both.

IDs and timings only: never document text, signed URLs or tokens.
"""
from __future__ import annotations

import json
import logging
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

_context: ContextVar[dict[str, Any] | None] = ContextVar("log_context", default=None)

FIELDS = ("stage", "duration_ms", "outcome", "attempt", "error_code", "retry_in_s", "page", "records", "neurons", "provider", "signal")


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry: dict[str, Any] = {
            "level": record.levelname.lower().replace("warning", "warn"),
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "service": "ai-worker",
            **(_context.get() or {}),
        }
        entry.update({k: record.__dict__[k] for k in FIELDS if record.__dict__.get(k) is not None})
        entry["msg"] = record.getMessage()
        if record.exc_info and record.exc_info[1] is not None:
            # Type and location only. The message can quote the document (pydantic) or a signed URL (httpx).
            entry["error"] = type(record.exc_info[1]).__name__
            tb = record.exc_info[2]
            frames = []
            while tb is not None:
                frames.append(f"{tb.tb_frame.f_code.co_filename.rsplit('/', 1)[-1]}:{tb.tb_lineno}")
                tb = tb.tb_next
            entry["trace"] = frames[-8:]
        return json.dumps(entry, ensure_ascii=False, default=str)


def configure(level: int = logging.INFO) -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=level, handlers=[handler], force=True)
    # httpx logs every request URL at INFO: that includes short-lived signed links to the documents.
    for noisy in ("httpx", "httpcore"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


@contextmanager
def context(**fields: Any) -> Iterator[None]:
    token = _context.set({**(_context.get() or {}), **{k: str(v) for k, v in fields.items() if v is not None}})
    try:
        yield
    finally:
        _context.reset(token)


@contextmanager
def stage(log: logging.Logger, name: str, **fields: Any) -> Iterator[None]:
    """Log how long one pipeline step took and whether it worked."""
    started = time.monotonic()
    outcome = "error"
    try:
        yield
        outcome = "ok"
    finally:
        ms = int((time.monotonic() - started) * 1000)
        log.info("%s %s", name, outcome, extra={"stage": name, "duration_ms": ms, "outcome": outcome, **fields})
