"""SIGTERM/SIGINT handling for the worker.

A deploy sends SIGTERM and kills the process about 30 s later, but one model call can take minutes. So the slow part
of a job (download, OCR, model calls) is interrupted and the job handed back to the queue; the short part that writes
results is never interrupted.
"""
from __future__ import annotations

import logging
import signal
from collections.abc import Iterator
from contextlib import contextmanager
from types import FrameType

log = logging.getLogger("noticeflow.worker")


class ShutdownRequested(BaseException):
    """Not an Exception, so no `except Exception` on the way up mistakes it for a failed job."""


class Shutdown:
    def __init__(self) -> None:
        self.requested = False
        self._interruptible = False

    def install(self) -> None:
        for name in ("SIGTERM", "SIGINT"):
            signal.signal(getattr(signal, name), self._on_signal)

    def _on_signal(self, signum: int, _frame: FrameType | None) -> None:
        self.request()

    def request(self) -> None:
        self.requested = True
        if self._interruptible:
            self._interruptible = False  # raise once: a second signal must not break the cleanup
            raise ShutdownRequested()

    @contextmanager
    def interruptible(self) -> Iterator[None]:
        if self.requested:
            raise ShutdownRequested()
        self._interruptible = True
        try:
            yield
        finally:
            self._interruptible = False
