"""Database for the worker's integration tests: the LOCAL Supabase stack only, connected AS the `ai_worker` role, so a
missing grant or RLS policy fails here and not in production. Skipped when the stack is not running, unless CI sets
REQUIRE_TEST_DB=1."""
import json
import os
import uuid
from types import SimpleNamespace
from urllib.parse import urlsplit

import psycopg
import pytest

DSN = os.environ.get("TEST_DATABASE_URL") or "postgresql://postgres:postgres@127.0.0.1:54322/postgres"
if urlsplit(DSN).hostname not in {"127.0.0.1", "localhost", "::1"}:
    raise RuntimeError("TEST_DATABASE_URL must point at a local database; these tests write test data")
WORKER_DSN = DSN + ("&" if "?" in DSN else "?") + "options=-c%20role%3Dai_worker"


@pytest.fixture(scope="session")
def admin():
    try:
        conn = psycopg.connect(DSN, autocommit=True, connect_timeout=3)
        conn.execute("select 1 from worker_heartbeats limit 1")
    except psycopg.Error as err:
        if os.environ.get("REQUIRE_TEST_DB") == "1":
            pytest.fail(f"REQUIRE_TEST_DB=1 but the test database is not usable: {type(err).__name__}")
        pytest.skip("local database not running or not migrated")
    conn.execute("grant ai_worker to postgres")  # lets the test connection switch to the role; no password needed
    yield conn
    conn.close()


@pytest.fixture
def worker_conn(admin):
    with psycopg.connect(WORKER_DSN, autocommit=True) as conn:
        assert conn.execute("select current_user").fetchone()[0] == "ai_worker"
        yield conn


@pytest.fixture
def queued(admin):
    """A synthetic user with one text notice, a job row and its queue message. `read()` delivers only that message, so
    nothing else in the queue is touched."""
    from app.queue import QueueMessage

    user, source, job = (str(uuid.uuid4()) for _ in range(3))
    admin.execute("insert into auth.users (id, email, aud, role) values (%s, %s, 'authenticated', 'authenticated')", (user, f"worker-{user}@test.invalid"))
    admin.execute("insert into source_items (id, user_id, source_type, status, body_text) values (%s, %s, 'telegram', 'queued', 'DBMS exam on 12/12/2026 at 9:30 AM')", (source, user))
    admin.execute("insert into processing_jobs (id, user_id, source_id, job_type) values (%s, %s, %s, 'PROCESS_SOURCE')", (job, user, source))
    body = {"job_id": job, "source_id": source, "user_id": user, "job_type": "PROCESS_SOURCE", "schema_version": "1.1", "request_id": "trace-worker-1"}
    msg_id = admin.execute("select pgmq.send('process_source', %s::jsonb)", (json.dumps(body),)).fetchone()[0]

    def read(conn):
        admin.execute("update pgmq.q_process_source set vt = clock_timestamp() - interval '5 s' where msg_id = %s", (msg_id,))
        row = conn.execute("select msg_id, read_ct, message from pgmq.read('process_source', 60, 1, %s::jsonb)", (json.dumps({"job_id": job}),)).fetchone()
        return QueueMessage(*row) if row else None

    def rows(table):
        return admin.execute(f"select message from pgmq.{table} where message->>'job_id' = %s order by msg_id", (job,)).fetchall()

    def state():
        cols = "status, attempts, max_attempts, last_error, last_error_code, next_retry_at"
        return SimpleNamespace(**dict(zip(cols.split(", "), admin.execute(f"select {cols} from processing_jobs where id = %s", (job,)).fetchone(), strict=True)))

    yield SimpleNamespace(user=user, source=source, job=job, msg_id=msg_id, read=read, rows=rows, state=state)
    for table in ("q_process_source", "a_process_source", "q_extraction_results"):
        admin.execute(f"delete from pgmq.{table} where message->>'job_id' = %s", (job,))
    admin.execute("delete from auth.users where id = %s", (user,))
