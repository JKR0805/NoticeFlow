"""Pure retry policy (mirrors services/api/src/queue/retry.ts)."""
import random as _random
from typing import Callable, Literal

Decision = Literal["process", "dead_letter"]


def decide(read_ct: int, max_attempts: int) -> Decision:
    """read_ct counts every delivery of the message, including the current one."""
    return "dead_letter" if read_ct > max_attempts else "process"


def backoff_seconds(
    read_ct: int,
    rand: Callable[[], float] = _random.random,
    base: int = 5,
    cap: int = 600,
) -> int:
    exp = min(cap, base * 2 ** max(0, read_ct - 1))
    return max(1, int(rand() * exp))
