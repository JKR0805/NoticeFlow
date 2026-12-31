"""Tells the API that this worker is alive (GET /ready, GET /api/ops/status).

Runs in its own thread with its own connection, because one model call can block the main loop for minutes. It also
watches the main loop: if that has made no progress for far longer than any job may take, the beat stops, so a hung
worker is reported as down instead of looking healthy forever.
"""
from __future__ import annotations

import logging
import os
import socket
import threading
import time

import psycopg

log = logging.getLogger("noticeflow.heartbeat")

INTERVAL_SECONDS = 15.0  # the API calls a worker stale after 60 s


def worker_version() -> str:
    return os.environ.get("GIT_SHA") or "dev"


class Heartbeat:
    def __init__(self, dsn: str, provider: str, daily_budget: float | None, stall_seconds: float, interval: float = INTERVAL_SECONDS, worker_id: str | None = None):
        self._dsn = dsn
        self._provider = provider
        self._budget = daily_budget
        self._stall = stall_seconds
        self._interval = interval
        self.worker_id = worker_id or socket.gethostname()
        self._stop = threading.Event()
        self._progress = time.monotonic()
        self._job_id: str | None = None
        self._thread = threading.Thread(target=self._run, name="heartbeat", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def progress(self, job_id: str | None = None) -> None:
        """Called by the main loop on every poll and at the start of every job."""
        self._progress = time.monotonic()
        self._job_id = job_id

    def stop(self) -> None:
        """Stop beating and remove the row, so readiness drops at once on a clean shutdown."""
        self._stop.set()
        self._thread.join(timeout=5)

    def beat(self, conn: psycopg.Connection) -> bool:
        if time.monotonic() - self._progress > self._stall:
            log.error("the worker loop has stalled; not reporting as alive")
            return False
        conn.execute(
            """insert into worker_heartbeats (worker_id, provider, daily_budget, version, current_job_id, started_at, last_seen_at)
               values (%s, %s, %s, %s, %s, clock_timestamp(), clock_timestamp())
               on conflict (worker_id) do update set provider = excluded.provider, daily_budget = excluded.daily_budget,
                 version = excluded.version, current_job_id = excluded.current_job_id, last_seen_at = excluded.last_seen_at""",
            (self.worker_id, self._provider, self._budget, worker_version(), self._job_id),
        )
        return True

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                with psycopg.connect(self._dsn, autocommit=True, connect_timeout=10) as conn:
                    # Containers get a new hostname per deploy: drop the rows of workers long gone.
                    conn.execute("delete from worker_heartbeats where last_seen_at < now() - interval '1 day'")
                    while not self._stop.is_set():
                        self.beat(conn)
                        self._stop.wait(self._interval)
                    conn.execute("delete from worker_heartbeats where worker_id = %s", (self.worker_id,))
            except psycopg.Error as err:
                log.warning("heartbeat failed (%s); retrying", type(err).__name__)
                self._stop.wait(self._interval)
