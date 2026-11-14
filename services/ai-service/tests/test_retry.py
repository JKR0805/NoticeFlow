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
