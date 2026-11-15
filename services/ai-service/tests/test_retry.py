from app.retry import backoff_seconds, decide


def test_decide_within_limit():
    assert decide(1, 3) == "process"
    assert decide(3, 3) == "process"


def test_decide_dead_letters_after_limit():
    assert decide(4, 3) == "dead_letter"


def test_backoff_capped_and_minimum_one():
    assert backoff_seconds(1, rand=lambda: 0.0) == 1
    assert backoff_seconds(30, rand=lambda: 0.999999) <= 600
    assert backoff_seconds(3, rand=lambda: 0.999999) <= 20


def test_a_provider_error_waits_minutes_not_seconds():
    from app.errors import ModelOutputError, ProviderError
    from app.retry import PROVIDER_RETRY_FLOOR, retry_delay

    for err in (ProviderError("timeout"), ModelOutputError("bad json")):
        assert retry_delay(err, 1, rand=lambda: 0.0) == PROVIDER_RETRY_FLOOR  # never below the floor, even at the lowest jitter
        assert retry_delay(err, 1, rand=lambda: 0.999) < 2 * PROVIDER_RETRY_FLOOR


def test_other_errors_keep_the_short_backoff():
    from app.retry import retry_delay

    assert retry_delay(RuntimeError("db hiccup"), 1, rand=lambda: 0.0) == 1
