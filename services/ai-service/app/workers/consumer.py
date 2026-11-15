"""Consumes `process_source`, publishes to `extraction_results`.

Retry semantics (plan §4): failures leave the message to reappear after a backoff visibility
timeout; once read_ct exceeds max_attempts the job is reported failed to Node and archived.
Quota exhaustion is reported as `waiting_quota` and Node re-enqueues with a delay, so data is never lost.
"""
import logging
import time

import psycopg
from pydantic import ValidationError

from .. import queue as q
from ..config import Settings, get_settings
from ..node_client import NodeClient
from ..pipeline import extract, failure_message, record_run_and_build_result, record_spend
from ..providers.base import ExtractionProvider, QuotaExhausted
from ..errors import PermanentFailure
from ..providers.cloudflare import CloudflareProvider
from ..providers.stub import StubProvider
from ..retry import decide, retry_delay
from ..schemas_generated.job import JobMessage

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


def handle_message(
    conn: psycopg.Connection, msg: q.QueueMessage, settings: Settings, node: NodeClient, provider: ExtractionProvider
) -> None:
    try:
        job = JobMessage.model_validate(msg.message)
    except ValidationError as err:
        log.error("invalid job message %s; archiving: %s", msg.msg_id, err)
        q.archive(conn, IN_QUEUE, msg.msg_id)
        return

    if decide(msg.read_ct, settings.max_attempts) == "dead_letter":
        log.error("job %s exceeded max attempts; reporting failure", job.job_id)
        with conn.transaction():
            q.send(conn, OUT_QUEUE, failure_message(job, "failed", "max attempts exceeded"))
            q.archive(conn, IN_QUEUE, msg.msg_id)
        return

    conn.execute(
        "update processing_jobs set status = 'running', attempts = %s where id = %s and user_id = %s",
        (msg.read_ct, str(job.job_id), str(job.user_id)),
    )
    try:
        ex = extract(conn, job, node, provider, settings)  # slow work outside any transaction
        with conn.transaction():
            result = record_run_and_build_result(conn, job, provider, ex)
            q.send(conn, OUT_QUEUE, result)
            q.delete(conn, IN_QUEUE, msg.msg_id)
        log.info("job %s processed (%d records)", job.job_id, len(ex.records))
    except PermanentFailure as err:
        # Retrying cannot help: fail now so the user sees the reason and can act.
        log.warning("job %s failed permanently: %s", job.job_id, err)
        record_spend(conn, job, provider, "permanent_failure")
        with conn.transaction():
            q.send(conn, OUT_QUEUE, failure_message(job, "failed", str(err)))
            q.delete(conn, IN_QUEUE, msg.msg_id)
    except QuotaExhausted as quota:
        record_spend(conn, job, provider, "quota")
        with conn.transaction():
            q.send(conn, OUT_QUEUE, failure_message(job, "waiting_quota", "provider quota exhausted", quota.retry_after_seconds))
            q.delete(conn, IN_QUEUE, msg.msg_id)
    except Exception as err:  # noqa: BLE001 - any failure is retried with backoff
        record_spend(conn, job, provider, type(err).__name__)
        delay = retry_delay(err, msg.read_ct)
        log.warning("job %s failed (attempt %d): %s; retry in %ss", job.job_id, msg.read_ct, err, delay)
        q.set_vt(conn, IN_QUEUE, msg.msg_id, delay)


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    settings = get_settings()
    node = NodeClient(settings.node_internal_url, settings.ai_service_auth_token, settings.max_file_size_mb * 1024 * 1024)
    provider = build_provider(settings)
    log.info("worker started (provider=%s)", provider.name)
    while True:
        try:
            with psycopg.connect(settings.worker_database_url, autocommit=True) as conn:
                while True:
                    messages = q.read(conn, IN_QUEUE, settings.visibility_seconds, qty=1)
                    for msg in messages:
                        try:
                            handle_message(conn, msg, settings, node, provider)
                        except psycopg.OperationalError:
                            raise  # connection problem: reconnect below
                        except Exception:  # noqa: BLE001 - one bad message must not kill the worker
                            # The message stays in the queue and reappears after its visibility timeout.
                            log.exception("unhandled error processing message %s", msg.msg_id)
                            time.sleep(settings.poll_seconds)
                    if not messages:
                        time.sleep(settings.poll_seconds)
        except psycopg.OperationalError as err:
            log.error("database connection lost: %s; reconnecting in 5s", err)
            time.sleep(5)


if __name__ == "__main__":
    run()
