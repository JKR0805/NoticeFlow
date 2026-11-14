import { sql } from 'kysely';
import type { Db } from '../db/client.js';
import { readMessages, type QueueMessage, type QueueName } from '../queue/client.js';

/**
 * Read from a test queue, tolerating a clock that jumps around.
 *
 * PGMQ hides a message until `vt <= clock_timestamp()`. The local Docker Desktop database clock drifts fast and
 * then snaps BACK by up to ~1 second, so a message that was just read (or just sent) can be invisible for a
 * moment even though it is plainly in the queue. A single read would then wrongly find nothing.
 *
 * So: if a read returns nothing but the queue is not empty, wait a little and try again (up to `maxWaitMs`).
 * An empty queue returns immediately. Tests only; production code does not need this.
 */
export async function readVisible(db: Db, queue: QueueName, qty = 20, maxWaitMs = 4000): Promise<QueueMessage[]> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const msgs = await readMessages(db, queue, 0, qty);
    if (msgs.length > 0) return msgs;
    const depth = Number((await sql<{ n: string }>`select count(*)::text as n from ${sql.table(`pgmq.q_${queue}`)}`.execute(db)).rows[0]!.n);
    if (depth === 0 || Date.now() > deadline) return [];
    await new Promise((r) => setTimeout(r, 50));
  }
}
