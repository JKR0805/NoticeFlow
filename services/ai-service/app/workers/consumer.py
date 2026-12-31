"""Consumes `process_source`, publishes to `extraction_results`.

Retry semantics (plan §4): failures leave the message to reappear after a backoff visibility
timeout; once read_ct exceeds max_attempts the job is reported failed to Node and archived.
Quota exhaustion is reported as `waiting_quota` and Node re-enqueues with a delay, so data is never lost.
Every state change is also written to the job row, which is what the API and the UI show.
"""
import logging
import time

import psycopg
from pydantic import ValidationError

from .. import logs
from .. import queue as q
from ..config import Settings, get_settings
from ..errors import PermanentFailure, describe
from ..heartbeat import Heartbeat
from ..node_client import NodeClient
from ..pipeline import extract, failure_message, record_run_and_build_result, record_spend
from ..providers.base import ExtractionProvider, QuotaExhausted
from ..providers.cloudflare import CloudflareProvider
from ..providers.stub import StubProvider
from ..retry import decide, retry_delay
from ..schemas_generated.job import JobMessage
from ..shutdown import Shutdown, ShutdownRequested

log = logging.getLogger("noticeflow.worker")
IN_QUEUE = "process_source"
OUT_QUEUE = "extraction_results"


def build_provider(settings: Settings) -> ExtractionProvider:
    # Only configured providers are ever used; there is no automatic fallback of private content (plan §11).
    first = settings.providers[0] if settings.providers else "stub"
    if first == "stub":
        return StubProvider(emit_sample=settings.stub_emit_sample)
    if first == "cloudflare":
        return CloudflareProvider(
            account_id=settings.cloudflare_account_id,
            api_token=settings.cloudflare_api_token,
            model=settings.cloudflare_vision_model,
            text_model=settings.cloudflare_text_model,
            speech_model=settings.cloudflare_speech_model,
            max_tokens=settings.cloudflare_max_tokens,
            default_timezone=settings.default_timezone,
            daily_neuron_budget=settings.cloudflare_daily_neuron_budget,
        )
    raise RuntimeError(f"provider '{first}' is not implemented yet (M2)")


def _set_job(conn: psycopg.Connection, job: JobMessage, status: str, attempts: int, settings: Settings) -> bool:
    """Start an attempt. False when the job already ended, i.e. this is a stale or duplicate delivery."""
    cur = conn.execute(
        """update processing_jobs set status = %s, attempts = %s, max_attempts = %s, next_retry_at = null
           where id = %s and user_id = %s and status not in ('succeeded', 'failed')""",
        (status, attempts, settings.max_attempts, str(job.job_id), str(job.user_id)),
    )
    return cur.rowcount > 0


def _give_up(conn: psycopg.Connection, msg: q.QueueMessage, job: JobMessage, code: str, error: str) -> None:
    """Report the failure to Node and keep the message in the archive table, together or not at all."""
    with conn.transaction():
        q.send(conn, OUT_QUEUE, failure_message(job, "failed", error, code=code))
        q.archive(conn, IN_QUEUE, msg.msg_id)


def handle_message(
    conn: psycopg.Connection, msg: q.QueueMessage, settings: Settings, node: NodeClient, provider: ExtractionProvider,
    shutdown: Shutdown | None = None,
) -> None:
    try:
        job = JobMessage.model_validate(msg.message)
    except ValidationError as err:
        log.error("invalid job message %s (%d problems); archiving", msg.msg_id, err.error_count())
        q.archive(conn, IN_QUEUE, msg.msg_id)
        return
    with logs.context(request_id=job.request_id, job_id=job.job_id, notice_id=job.source_id):
        _handle_job(conn, msg, job, settings, node, provider, shutdown or Shutdown())


def _handle_job(
    conn: psycopg.Connection, msg: q.QueueMessage, job: JobMessage, settings: Settings, node: NodeClient,
    provider: ExtractionProvider, shutdown: Shutdown,
) -> None:
    started = time.monotonic()

    def done(outcome: str, **extra: object) -> None:
        ms = int((time.monotonic() - started) * 1000)
        level = logging.INFO if outcome == "ok" else logging.WARNING
        log.log(level, "extraction job %s", outcome, extra={"stage": "extraction", "outcome": outcome, "attempt": msg.read_ct, "duration_ms": ms, **extra})

    if not _set_job(conn, job, "running", min(msg.read_ct, settings.max_attempts), settings):
        log.warning("the job already ended; dropping a stale message")
        q.delete(conn, IN_QUEUE, msg.msg_id)
        return

    if decide(msg.read_ct, settings.max_attempts) == "dead_letter":  # e.g. the worker was killed on the last attempt
        _give_up(conn, msg, job, "max_attempts", f"Stopped after {settings.max_attempts} attempts.")
        done("failed", error_code="max_attempts")
        return

    try:
        with shutdown.interruptible():
            ex = extract(conn, job, node, provider, settings)  # slow work outside any transaction
        with conn.transaction():
            result = record_run_and_build_result(conn, job, provider, ex)
            q.send(conn, OUT_QUEUE, result)
            q.delete(conn, IN_QUEUE, msg.msg_id)
        done("ok", records=len(ex.records), neurons=round(float(ex.provider_result.usage.get("neurons") or 0), 1))
    except ShutdownRequested:
        # The signal may have cut a query short, so do not trust `conn` any more.
        with psycopg.connect(settings.worker_database_url, autocommit=True, connect_timeout=5) as fresh:
            record_spend(fresh, job, provider, "shutdown")
            fresh.execute("update processing_jobs set status = 'queued', attempts = %s where id = %s and user_id = %s", (msg.read_ct - 1, str(job.job_id), str(job.user_id)))
            q.release(fresh, IN_QUEUE, msg.msg_id)
        done("released")
    except PermanentFailure as err:
        # Retrying cannot help: fail now so the user sees the reason and can act.
        code, text = describe(err)
        record_spend(conn, job, provider, "permanent_failure")
        _give_up(conn, msg, job, code, text)
        done("failed", error_code=code)
    except QuotaExhausted as quota:
        record_spend(conn, job, provider, "quota")
        with conn.transaction():
            q.send(conn, OUT_QUEUE, failure_message(job, "waiting_quota", "provider quota exhausted", quota.retry_after_seconds, "quota"))
            q.delete(conn, IN_QUEUE, msg.msg_id)
        done("quota", error_code="quota", retry_in_s=quota.retry_after_seconds)
    except Exception as err:  # noqa: BLE001 - any failure is retried with backoff
        code, text = describe(err)
        record_spend(conn, job, provider, type(err).__name__)
        if code == "internal_error":
            log.error("unexpected error", exc_info=err)
        if msg.read_ct >= settings.max_attempts:  # no attempts left: do not make the user wait out one more backoff
            _give_up(conn, msg, job, code, f"Stopped after {msg.read_ct} attempts. {text}")
            done("failed", error_code=code)
            return
        delay = retry_delay(err, msg.read_ct)
        with conn.transaction():
            conn.execute(
                """update processing_jobs set status = 'queued', last_error = %s, last_error_code = %s,
                     next_retry_at = now() + make_interval(secs => %s) where id = %s and user_id = %s""",
                (text, code, delay, str(job.job_id), str(job.user_id)),
            )
            q.set_vt(conn, IN_QUEUE, msg.msg_id, delay)
        done("retry", error_code=code, retry_in_s=delay)


def run(shutdown: Shutdown | None = None) -> None:
    logs.configure()
    settings = get_settings()
    shutdown = shutdown or Shutdown()
    shutdown.install()
    node = NodeClient(settings.node_internal_url, settings.ai_service_auth_token, settings.max_file_size_mb * 1024 * 1024)
    provider = build_provider(settings)
    # A long PDF makes several model calls, so allow far more than one visibility timeout before calling it a hang.
    heartbeat = Heartbeat(settings.worker_database_url, provider.name, getattr(provider, "daily_neuron_budget", None), stall_seconds=4 * settings.visibility_seconds)
    heartbeat.start()
    log.info("worker started", extra={"provider": provider.name})
    try:
        while not shutdown.requested:
            try:
                with psycopg.connect(settings.worker_database_url, autocommit=True) as conn:
                    _consume(conn, settings, node, provider, shutdown, heartbeat)
            except psycopg.OperationalError as err:
                log.error("database connection lost (%s); reconnecting in 5s", type(err).__name__)
                time.sleep(5)
    finally:
        heartbeat.stop()
        log.info("worker stopped")


def _consume(
    conn: psycopg.Connection, settings: Settings, node: NodeClient, provider: ExtractionProvider, shutdown: Shutdown, heartbeat: Heartbeat
) -> None:
    while not shutdown.requested:
        heartbeat.progress()
        messages = q.read(conn, IN_QUEUE, settings.visibility_seconds, qty=1)
        for msg in messages:
            heartbeat.progress(str(msg.message.get("job_id") or "") or None)
            try:
                handle_message(conn, msg, settings, node, provider, shutdown)
            except psycopg.OperationalError:
                raise  # connection problem: reconnect in run()
            except Exception:  # noqa: BLE001 - one bad message must not kill the worker
                # The message stays in the queue and reappears after its visibility timeout.
                log.exception("unhandled error processing message %s", msg.msg_id)
                time.sleep(settings.poll_seconds)
        if not messages and not shutdown.requested:
            time.sleep(settings.poll_seconds)


if __name__ == "__main__":
    run()
