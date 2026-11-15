import { sql, type Kysely, type Transaction } from 'kysely';

// Either the pool or an open transaction, so callers can enqueue atomically with their writes.
type Exec = Kysely<any> | Transaction<any>;

// The *_test queues exist only so integration tests never share a queue with a running dev consumer or worker.
export type QueueName =
  | 'ingest' | 'process_source' | 'extraction_results' | 'calendar_actions' | 'telegram_out'
  | 'calendar_actions_test' | 'ingest_test' | 'process_source_test' | 'telegram_out_test'
  | 'ingest_tg_test' | 'process_source_tg_test';

export interface QueueMessage<T = unknown> {
  msgId: string; // bigint comes back from pg as a string
  readCount: number;
  message: T;
}

export async function sendMessage(db: Exec, queue: QueueName, message: object, delaySeconds = 0): Promise<string> {
  const res = await sql<{ msg_id: string }>`
    select pgmq.send(${queue}::text, ${JSON.stringify(message)}::jsonb, ${delaySeconds}::integer) as msg_id`.execute(db);
  const row = res.rows[0];
  if (!row) throw new Error(`pgmq.send returned no id for queue ${queue}`);
  return String(row.msg_id);
}

/** Read up to `qty` messages; they stay invisible to other consumers for `visibilitySeconds`. */
export async function readMessages<T = unknown>(
  db: Exec,
  queue: QueueName,
  visibilitySeconds: number,
  qty = 1,
): Promise<QueueMessage<T>[]> {
  const res = await sql<{ msg_id: string; read_ct: number; message: T }>`
    select msg_id, read_ct, message from pgmq.read(${queue}::text, ${visibilitySeconds}::integer, ${qty}::integer)`.execute(db);
  return res.rows.map((r) => ({ msgId: String(r.msg_id), readCount: Number(r.read_ct), message: r.message }));
}

export async function deleteMessage(db: Exec, queue: QueueName, msgId: string): Promise<void> {
  await sql`select pgmq.delete(${queue}::text, ${msgId}::bigint)`.execute(db);
}

/** Move to the archive table (our dead-letter mechanism: PGMQ has no native DLQ). */
export async function archiveMessage(db: Exec, queue: QueueName, msgId: string): Promise<void> {
  await sql`select pgmq.archive(${queue}::text, ${msgId}::bigint)`.execute(db);
}

/** Make a message visible again after `seconds` (used for backoff). */
export async function setVisibility(db: Exec, queue: QueueName, msgId: string, seconds: number): Promise<void> {
  await sql`select pgmq.set_vt(${queue}::text, ${msgId}::bigint, ${seconds}::integer)`.execute(db);
}
