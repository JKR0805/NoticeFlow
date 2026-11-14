"""Thin PGMQ helpers over psycopg. The worker's `ai_worker` role can only touch
process_source (consume) and extraction_results (publish)."""
from dataclasses import dataclass
from typing import Any

import psycopg
from psycopg.types.json import Jsonb


@dataclass(frozen=True)
class QueueMessage:
    msg_id: int
    read_ct: int
    message: dict[str, Any]


def read(conn: psycopg.Connection, queue: str, vt_seconds: int, qty: int = 1) -> list[QueueMessage]:
    rows = conn.execute(
        "select msg_id, read_ct, message from pgmq.read(%s::text, %s::integer, %s::integer)",
        (queue, vt_seconds, qty),
    ).fetchall()
    return [QueueMessage(int(r[0]), int(r[1]), r[2]) for r in rows]


def send(conn: psycopg.Connection, queue: str, message: dict[str, Any], delay_seconds: int = 0) -> int:
    row = conn.execute(
        "select pgmq.send(%s::text, %s::jsonb, %s::integer)",
        (queue, Jsonb(message), delay_seconds),
    ).fetchone()
    assert row is not None
    return int(row[0])


def delete(conn: psycopg.Connection, queue: str, msg_id: int) -> None:
    conn.execute("select pgmq.delete(%s::text, %s::bigint)", (queue, msg_id))


def archive(conn: psycopg.Connection, queue: str, msg_id: int) -> None:
    conn.execute("select pgmq.archive(%s::text, %s::bigint)", (queue, msg_id))


def set_vt(conn: psycopg.Connection, queue: str, msg_id: int, seconds: int) -> None:
    conn.execute("select pgmq.set_vt(%s::text, %s::bigint, %s::integer)", (queue, msg_id, seconds))
