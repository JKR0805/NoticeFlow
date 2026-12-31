"""The worker against the real local Postgres + PGMQ, as the restricted `ai_worker` role."""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import psycopg
import pytest

from app.config import Settings
from app.errors import PermanentFailure, ProviderError
from app.heartbeat import Heartbeat
from app.providers.stub import StubProvider
from app.shutdown import Shutdown, ShutdownRequested
from app.workers.consumer import handle_message

from .conftest import WORKER_DSN


def settings(**kw):
    return Settings(_env_file=None, worker_database_url=WORKER_DSN, ai_service_auth_token="x" * 20, enabled_providers="stub", **kw)


class Failing(StubProvider):
    def __init__(self, error: BaseException, neurons: float = 0):
        super().__init__()
        self._error, self._neurons = error, neurons

    def extract(self, pages, schema, instructions):
        self.usage = {"requests": 1, "neurons": self._neurons}
        raise self._error


def deliver(conn, queued, provider, **kw):
    msg = queued.read(conn)
    assert msg is not None
    handle_message(conn, msg, settings(), None, provider, **kw)


def test_success_publishes_the_result_with_the_request_id(worker_conn, queued):
    deliver(worker_conn, queued, StubProvider(emit_sample=True))
    (result,) = queued.rows("q_extraction_results")[0]
    assert result["status"] == "complete" and result["request_id"] == "trace-worker-1" and len(result["records"]) == 1
    assert queued.rows("q_process_source") == []
    assert queued.state().status == "running"  # Node marks it succeeded when it saves the result


def test_a_retryable_failure_is_visible_on_the_job_and_the_last_attempt_is_archived(worker_conn, queued, admin):
    bad = Failing(ProviderError("Cloudflare request failed: ReadTimeout"), neurons=300)
    deliver(worker_conn, queued, bad)
    s = queued.state()
    assert (s.status, s.attempts, s.max_attempts, s.last_error_code) == ("queued", 1, 3, "provider_error")
    assert s.next_retry_at is not None
    assert queued.rows("q_extraction_results") == []

    deliver(worker_conn, queued, bad)
    deliver(worker_conn, queued, bad)  # third and last
    assert queued.rows("q_process_source") == [] and len(queued.rows("a_process_source")) == 1
    (result,) = queued.rows("q_extraction_results")[0]
    assert (result["status"], result["error_code"]) == ("failed", "provider_error")
    assert "3 attempts" in result["error"]
    spent = admin.execute("select count(*), sum(neurons) from model_usage where user_id = %s", (queued.user,)).fetchone()
    assert spent == (3, 900)


def test_unexpected_errors_never_leak_their_message(worker_conn, queued, caplog):
    deliver(worker_conn, queued, Failing(ValueError("student Priya, https://signed.example/x?token=abc")))
    s = queued.state()
    assert s.last_error_code == "internal_error" and "Priya" not in s.last_error and "token" not in s.last_error


def test_permanent_failure_archives_at_once(worker_conn, queued):
    deliver(worker_conn, queued, Failing(PermanentFailure("too many pages (limit 10)")))
    assert len(queued.rows("a_process_source")) == 1
    assert queued.rows("q_extraction_results")[0][0]["error"] == "too many pages (limit 10)"


def test_a_stale_message_for_a_finished_job_spends_nothing(worker_conn, queued, admin):
    admin.execute("update processing_jobs set status = 'succeeded' where id = %s", (queued.job,))
    deliver(worker_conn, queued, Failing(AssertionError("must not be called")))
    assert queued.rows("q_process_source") == [] and queued.rows("q_extraction_results") == []
    assert queued.state().status == "succeeded"


def test_shutdown_hands_the_job_back_without_using_an_attempt(worker_conn, queued, admin):
    deliver(worker_conn, queued, Failing(ShutdownRequested(), neurons=300))
    s = queued.state()
    assert (s.status, s.attempts, s.next_retry_at) == ("queued", 0, None)
    read_ct, visible = admin.execute("select read_ct, vt <= clock_timestamp() + interval '1 s' from pgmq.q_process_source where msg_id = %s", (queued.msg_id,)).fetchone()
    assert read_ct == 0 and visible
    assert admin.execute("select error_type from model_usage where user_id = %s", (queued.user,)).fetchall() == [("shutdown",)]


def test_a_signal_only_interrupts_the_slow_part():
    s = Shutdown()
    s.request()  # outside: just remembered
    assert s.requested
    with pytest.raises(ShutdownRequested), s.interruptible():
        pass  # already requested: do not start
    s = Shutdown()
    with pytest.raises(ShutdownRequested), s.interruptible():
        s.request()
    s.request()  # a second signal during cleanup does not raise


def test_the_worker_role_still_cannot_reach_private_tables(worker_conn):
    for table in ("notice_records", "oauth_tokens", "integrations", "job_failures", "approvals", "calendar_links", "pgmq.q_calendar_actions"):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            worker_conn.execute(f"select 1 from {table}")
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        worker_conn.execute("update processing_jobs set user_id = gen_random_uuid()")


def test_heartbeat_reports_and_stops_when_the_loop_hangs(worker_conn, admin):
    hb = Heartbeat(WORKER_DSN, "cloudflare", 8000, stall_seconds=60, interval=0.05, worker_id="test-hb")
    row = lambda: admin.execute("select provider, daily_budget::int from worker_heartbeats where worker_id = 'test-hb'").fetchone()  # noqa: E731
    hb.start()
    for _ in range(100):
        if row():
            break
        time.sleep(0.05)
    assert row() == ("cloudflare", 8000)
    hb._progress -= 120  # the main loop has not moved for two minutes
    assert hb.beat(worker_conn) is False
    hb.stop()
    assert row() is None  # a clean stop makes readiness drop at once


@pytest.mark.skipif(sys.platform == "win32", reason="Windows cannot deliver SIGTERM to a process")
def test_sigterm_stops_the_real_process_cleanly(admin):
    env = {**os.environ, "WORKER_DATABASE_URL": WORKER_DSN, "AI_SERVICE_AUTH_TOKEN": "x" * 20, "ENABLED_PROVIDERS": "stub"}
    p = subprocess.Popen([sys.executable, "-m", "app.workers.consumer"], cwd=Path(__file__).parents[1], env=env, stdout=subprocess.PIPE, text=True)
    first = json.loads(p.stdout.readline())
    assert first["msg"] == "worker started" and first["service"] == "ai-worker"
    p.send_signal(signal.SIGTERM)
    out, _ = p.communicate(timeout=10)
    assert p.returncode == 0
    assert json.loads(out.strip().splitlines()[-1])["msg"] == "worker stopped"
