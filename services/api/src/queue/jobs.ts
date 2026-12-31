import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import { currentRequestId, withContext } from '../context.js';
import { sendMessage, setVisibility, type QueueMessage, type QueueName } from './client.js';
import { backoffSeconds } from './retry.js';

/**
 * The job lifecycle, shared by every queue. A job row is the user-visible state of one piece of background work;
 * the PGMQ message is only how it gets picked up. Both are always written in the same transaction.
 */

type Exec = Kysely<any> | Transaction<any>;

export type JobType = 'PROCESS_SOURCE' | 'FETCH_WHATSAPP_MEDIA' | 'FETCH_TELEGRAM_FILE' | 'CALENDAR_CREATE' | 'CALENDAR_PATCH' | 'CALENDAR_REFRESH';
/** Delivery limits, as enforced by each consumer. The worker reports its own if configured differently. */
export const MAX_ATTEMPTS = { extraction: 3, ingest: 5, calendar: 5 } as const;
const maxAttemptsFor = (t: JobType) => (t === 'PROCESS_SOURCE' ? MAX_ATTEMPTS.extraction : t.startsWith('FETCH_') ? MAX_ATTEMPTS.ingest : MAX_ATTEMPTS.calendar);

// ---------------------------------------------------------------------- what the API shows

export type JobStatus = 'queued' | 'processing' | 'succeeded' | 'retrying' | 'failed_archived';
export interface JobView {
  id: string; job_type: JobType; source_id: string; record_id: string | null; status: JobStatus;
  attempt_count: number; max_attempts: number; last_error_code: string | null; last_error_message: string | null;
  next_retry_at: string | null; updated_at: string; manual_retries: number;
}
export const JOB_COLUMNS = [
  'id', 'job_type', 'source_id', 'record_id', 'status', 'attempts', 'max_attempts', 'last_error_code', 'last_error', 'next_retry_at', 'updated_at', 'manual_retries',
] as const;

/** The database enum predates this model; `queued` plus a scheduled retry time is what "retrying" means. */
export function jobStatus(row: { status: string; next_retry_at: unknown }): JobStatus {
  switch (row.status) {
    case 'running': return 'processing';
    case 'succeeded': return 'succeeded';
    case 'failed': return 'failed_archived';
    case 'waiting_quota': return 'retrying';
    default: return row.next_retry_at ? 'retrying' : 'queued';
  }
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
export function toJobView(row: Record<string, any>): JobView {
  const status = jobStatus(row as never);
  return {
    id: row.id, job_type: row.job_type, source_id: row.source_id, record_id: row.record_id ?? null, status,
    attempt_count: Number(row.attempts), max_attempts: Number(row.max_attempts),
    last_error_code: status === 'succeeded' ? null : row.last_error_code ?? (row.last_error ? 'unknown' : null),
    last_error_message: status === 'succeeded' || !row.last_error ? null : sanitizeError(row.last_error),
    next_retry_at: row.next_retry_at ? iso(row.next_retry_at) : null,
    updated_at: iso(row.updated_at), manual_retries: Number(row.manual_retries ?? 0),
  };
}

/** Last line of defence for text shown to the user: one line, no URLs (signed links, connection strings), no bearer tokens. */
export function sanitizeError(text: string): string {
  return (text.split('\n')[0] ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link removed]')
    .replace(/\b(bearer|bot)\s*[\w.:-]{12,}/gi, '[removed]')
    .slice(0, 500);
}

// ---------------------------------------------------------------------- transitions

export interface NewJob {
  id?: string; userId: string; sourceId: string; recordId?: string; type: JobType; queue: QueueName;
  /** Everything the consumer needs except job_id and request_id, which are added here. */
  message: Record<string, unknown>;
}

/** Insert the job row and its queue message. Call inside the transaction that writes whatever the job is about. */
export async function enqueueJob(trx: Transaction<any>, j: NewJob): Promise<string> {
  const id = j.id ?? randomUUID();
  const requestId = currentRequestId();
  await trx.insertInto('processing_jobs').values({
    id, user_id: j.userId, source_id: j.sourceId, record_id: j.recordId ?? null, job_type: j.type, status: 'queued',
    max_attempts: maxAttemptsFor(j.type), payload: JSON.stringify(j.message), request_id: requestId,
  }).execute();
  const msgId = await sendMessage(trx, j.queue, { ...j.message, job_id: id, request_id: requestId });
  await trx.updateTable('processing_jobs').set({ queue_msg_id: msgId }).where('id', '=', id).where('user_id', '=', j.userId).execute();
  return id;
}

export interface JobRef { jobId: string; userId: string }
const update = (db: Exec, r: JobRef) => db.updateTable('processing_jobs').where('id', '=', r.jobId).where('user_id', '=', r.userId);

/** Start an attempt. False when the job already finished, i.e. this is a stale or duplicate delivery. */
export async function startAttempt(db: Exec, r: JobRef, attempt: number): Promise<boolean> {
  const res = await update(db, r).set({ status: 'running', attempts: attempt, next_retry_at: null }).where('status', 'not in', ['succeeded', 'failed']).executeTakeFirst();
  return Number(res.numUpdatedRows) > 0;
}

export async function succeedJob(db: Exec, r: JobRef): Promise<void> {
  await update(db, r).set({ status: 'succeeded', last_error: null, last_error_code: null, next_retry_at: null, finished_at: sql`now()` }).execute();
}

/** The attempt failed but the queue will deliver it again in `seconds`. */
export async function scheduleRetry(db: Exec, r: JobRef, e: JobError, seconds: number): Promise<void> {
  await update(db, r).where('status', 'not in', ['succeeded', 'failed'])
    .set({ status: 'queued', last_error: e.message, last_error_code: e.code, next_retry_at: sql`now() + make_interval(secs => ${seconds})` }).execute();
}

/** Stop for good and leave a queryable failure row behind. Returns false if the job does not exist. */
export async function failJob(trx: Transaction<any>, r: JobRef & { sourceId?: string }, e: JobError, queue: string, msgId?: string): Promise<boolean> {
  const message = sanitizeError(e.message);
  let q = update(trx, r).set({ status: 'failed', last_error: message, last_error_code: e.code, next_retry_at: null, finished_at: sql`now()` });
  if (r.sourceId) q = q.where('source_id', '=', r.sourceId);
  const job = await q.returning(['source_id', 'record_id', 'job_type', 'attempts', 'queue_msg_id', 'request_id']).executeTakeFirst();
  if (!job) return false;
  await trx.insertInto('job_failures').values({
    user_id: r.userId, job_id: r.jobId, source_id: job.source_id, record_id: job.record_id, job_type: job.job_type, queue,
    queue_msg_id: msgId ?? job.queue_msg_id, attempts: job.attempts, error_code: e.code, error_message: message, request_id: job.request_id,
  }).execute();
  return true;
}

// ---------------------------------------------------------------------- errors

export interface JobError { code: string; message: string }
/** Errors whose message was written by us and is safe to show carry a `jobErrorCode`; anything else stays generic. */
export function describeError(err: unknown): JobError {
  const code = (err as { jobErrorCode?: unknown } | null)?.jobErrorCode;
  if (typeof code === 'string' && err instanceof Error) return { code, message: sanitizeError(err.message) };
  return { code: 'internal_error', message: 'Something went wrong on the server. The details are in its log.' };
}

// ---------------------------------------------------------------------- the consumer step

const idOf = (m: unknown, key: string): string | undefined => {
  const v = (m as Record<string, unknown> | null)?.[key];
  return typeof v === 'string' ? v : undefined;
};

export interface StepOptions {
  db: Kysely<any>; log: Logger; queue: QueueName; stage: string; maxAttempts: number;
  /** Handles one delivery; must dead-letter the message itself when `readCount > maxAttempts`. Throws to ask for a retry. */
  handle: (msg: QueueMessage) => Promise<void>;
  /** False when a failure here is not an attempt of the job itself (applying an extraction result). */
  trackJob?: boolean;
}

/**
 * One delivery, start to finish: run it with log context, and on a retryable error record the state and back off.
 * After the last allowed attempt the job is dead-lettered at once instead of waiting out a pointless backoff.
 */
export async function processMessage(o: StepOptions, msg: QueueMessage): Promise<void> {
  const ref = { jobId: idOf(msg.message, 'job_id'), userId: idOf(msg.message, 'user_id') };
  const ctx = { request_id: idOf(msg.message, 'request_id'), job_id: ref.jobId, notice_id: idOf(msg.message, 'source_id'), stage: o.stage };
  await withContext(ctx, async () => {
    const started = Date.now();
    const done = (outcome: string, extra: object = {}) =>
      o.log[outcome === 'ok' ? 'info' : 'warn']({ outcome, attempt: msg.readCount, duration_ms: Date.now() - started, ...extra }, `${o.stage} job ${outcome}`);
    try {
      await o.handle(msg);
      done('ok');
    } catch (err) {
      const e = describeError(err);
      const track = o.trackJob !== false && ref.jobId && ref.userId ? { jobId: ref.jobId, userId: ref.userId } : null;
      const last = msg.readCount >= o.maxAttempts;
      const seconds = backoffSeconds(msg.readCount);
      try {
        if (track) await scheduleRetry(o.db, track, e, seconds);
        if (last) await o.handle({ ...msg, readCount: o.maxAttempts + 1 });
        else await setVisibility(o.db, o.queue, msg.msgId, seconds);
      } catch (inner) {
        o.log.error({ err: inner }, 'could not record a failed attempt; the message returns after its visibility timeout');
      }
      done(last ? 'failed' : 'retry', { error_code: e.code, err: e.code === 'internal_error' ? err : undefined, retry_in_s: last ? undefined : seconds });
    }
  });
}

