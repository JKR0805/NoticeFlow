"""Provider abstraction (plan §11). Providers receive rendered pages, never raw file bytes,
and never get credentials or external-action tools."""
import time
from dataclasses import dataclass, field
from typing import Any, Protocol


@dataclass
class PageInput:
    page_number: int
    image_png: bytes | None = None   # rendered page or uploaded image
    native_text: str | None = None   # PDF text layer, if any
    ocr_text: str | None = None      # local OCR output, if run
    attachment_id: str | None = None  # which attachment this page came from (assigned by us, never by the model)
    note: str | None = None          # the sender's caption/message with the file: context, untrusted like the document


@dataclass
class ProviderResult:
    records: list[dict[str, Any]]    # raw record dicts, validated by the caller
    usage: dict[str, Any] = field(default_factory=dict)  # tokens/neurons, latency, ...
    raw_output: Any = None


def seconds_to_utc_midnight() -> int:
    """Daily free allocations reset at 00:00 UTC; wait until just after."""
    now = time.gmtime()
    return max(60, 86400 - (now.tm_hour * 3600 + now.tm_min * 60 + now.tm_sec) + 60)


class QuotaExhausted(Exception):
    """Provider quota/rate limit hit. The job is retried later; data is never dropped."""

    def __init__(self, retry_after_seconds: int = 900):
        super().__init__("provider quota exhausted")
        self.retry_after_seconds = retry_after_seconds


class ExtractionProvider(Protocol):
    name: str
    model: str

    def extract(self, pages: list[PageInput], schema: dict[str, Any], instructions: str) -> ProviderResult: ...

    def transcribe(self, audio: bytes) -> tuple[str, dict[str, Any]]: ...

    usage: dict[str, Any]  # what the current job has spent so far, including failed calls

    def begin_job(self) -> None: ...
