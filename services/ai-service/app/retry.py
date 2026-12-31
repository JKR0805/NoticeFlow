"""Pure retry policy (mirrors services/api/src/queue/retry.ts)."""
import random as _random
from collections.abc import Callable
from typing import Literal

Decision = Literal["process", "dead_letter"]

PROVIDER_RETRY_FLOOR = 300  # seconds


def decide(read_ct: int, max_attempts: int) -> Decision:
    """read_ct counts every delivery of the message, including the current one."""
    return "dead_letter" if read_ct > max_attempts else "process"


def retry_delay(err: Exception, read_ct: int, rand: Callable[[], float] = _random.random) -> int:
    """Backoff for a failed job. A provider error (typically a timeout) is NOT retried within seconds: Cloudflare
    usually finishes the request it timed out on, so an immediate retry pays twice and runs into rate limits."""
    from .errors import ProviderError

    delay = backoff_seconds(read_ct, rand)
    return max(delay, PROVIDER_RETRY_FLOOR + int(rand() * PROVIDER_RETRY_FLOOR)) if isinstance(err, ProviderError) else delay


def backoff_seconds(
    read_ct: int,
    rand: Callable[[], float] = _random.random,
    base: int = 5,
    cap: int = 600,
) -> int:
    exp = min(cap, base * 2 ** max(0, read_ct - 1))
    return max(1, int(rand() * exp))
