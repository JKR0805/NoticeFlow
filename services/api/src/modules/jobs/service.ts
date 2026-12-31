import { randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import { currentRequestId } from '../../context.js';
import type { Db } from '../../db/client.js';
import { sendMessage, type QueueName } from '../../queue/client.js';
import { JOB_COLUMNS, toJobView, type JobType, type JobView } from '../../queue/jobs.js';
import { connectedCalendarId, type CalendarJob } from '../calendar/service.js';
import { HttpError } from '../records/service.js';

export interface JobQueues { ingest: QueueName; processSource: QueueName; calendar: QueueName }
export const DEFAULT_JOB_QUEUES: JobQueues = { ingest: 'ingest', processSource: 'process_source', calendar: 'calendar_actions' };

export interface FailureView { error_code: string; error_message: string; attempts: number; queue: string; request_id: string | null; created_at: string }

/** Jobs that stopped for good and still need someone to act. A superseded Calendar job is history, not a to-do. */
export async function listFailedJobs(db: Db, userId: string, limit = 100): Promise<(JobView & { title: string | null })[]> {
  const rows = await db
    .selectFrom('processing_jobs as j')
    .innerJoin('source_items as s', 's.id', 'j.source_id')
    .leftJoin('notice_records as r', 'r.id', 'j.record_id')
    .leftJoin('calendar_links as l', 'l.current_job_id', 'j.id')
    .select(JOB_COLUMNS.map((c) => `j.${c}` as const))
    .select(['s.subject', 'r.title as record_title'])
    .where('j.user_id', '=', userId)
    .where('j.status', '=', 'failed')
    .where((eb) => eb.or([eb('j.record_id', 'is', null), eb('l.sync_status', '=', 'failed')]))
    .orderBy('j.updated_at', 'desc')
    .limit(limit)
    .execute();
  return rows.map((r) => ({ ...toJobView(r), title: (r.record_title ?? r.subject ?? null) as string | null }));
}

export async function getJob(db: Db, userId: string, jobId: string): Promise<{ job: JobView; failures: FailureView[] }> {
  const row = await db.selectFrom('processing_jobs').select([...JOB_COLUMNS]).where('id', '=', jobId).where('user_id', '=', userId).executeTakeFirst();
  if (!row) throw new HttpError(404, 'job not found');
  const failures = await db.selectFrom('job_failures')
    .select(['error_code', 'error_message', 'attempts', 'queue', 'request_id', 'created_at'])
    .where('job_id', '=', jobId).where('user_id', '=', userId).orderBy('created_at', 'desc').limit(20).execute();
  return { job: toJobView(row), failures: failures as unknown as FailureView[] };
}

const isCalendar = (t: string) => t.startsWith('CALENDAR_');

/** The message to send again. Rows from before payloads were stored can only be rebuilt for plain extraction. */
function messageFor(job: { job_type: string; source_id: string; payload: unknown }, userId: string): Record<string, unknown> {
  if (job.payload) return job.payload as Record<string, unknown>;
  if (job.job_type === 'PROCESS_SOURCE') return { source_id: job.source_id, user_id: userId, job_type: 'PROCESS_SOURCE', schema_version: '1.1' };
  throw new HttpError(409, 'This job is too old to be retried. Send the notice again.');
}

/** Re-check everything the original Calendar approval checked, and record this press as an approval of the same action. */
async function prepareCalendarRetry(trx: Transaction<any>, userId: string, recordId: string, jobId: string, calendarId: string, kind: CalendarJob['kind']) {
  // Lock order everywhere: record, link, job.
  const record = await trx.selectFrom('notice_records').select('status').where('id', '=', recordId).where('user_id', '=', userId).forUpdate().executeTakeFirst();
  const link = await trx.selectFrom('calendar_links').select(['id', 'sync_status', 'current_job_id']).where('record_id', '=', recordId).where('user_id', '=', userId).forUpdate().executeTakeFirst();
  if (!record || !link) throw new HttpError(404, 'job not found');
  if (link.current_job_id !== jobId || link.sync_status !== 'failed') throw new HttpError(409, 'A newer calendar sync replaced this one.');
  if (record.status !== 'approved') throw new HttpError(409, 'The record is no longer approved, so it cannot be added to the calendar.');
  await trx.updateTable('calendar_links').set({ sync_status: 'pending', last_error: null, google_calendar_id: calendarId }).where('id', '=', link.id).where('user_id', '=', userId).execute();
  if (kind !== 'refresh') {
    await trx.insertInto('approvals').values({
      id: randomUUID(), user_id: userId, record_id: recordId, action: kind === 'create' ? 'approve_calendar_create' : 'approve_calendar_update', note: 'manual retry',
    }).execute();
  }
}

export interface RetryOptions { queues?: JobQueues; /** Which job types this server can run right now. */ canRun?: (t: JobType) => boolean }

/**
 * Put a failed job back on its queue. Exactly-once by construction: the row is locked, only a `failed` job passes, and
 * the state change, audit entry and queue message commit together. A second click finds the job `queued` and gets a 409.
 */
export async function retryJob(db: Db, userId: string, jobId: string, { queues = DEFAULT_JOB_QUEUES, canRun = () => true }: RetryOptions = {}): Promise<JobView> {
  const seen = await db.selectFrom('processing_jobs').select(['job_type', 'record_id', 'payload']).where('id', '=', jobId).where('user_id', '=', userId).executeTakeFirst();
  if (!seen) throw new HttpError(404, 'job not found');
  const type = seen.job_type as JobType;
  if (!canRun(type)) throw new HttpError(409, type.startsWith('FETCH_') ? 'This channel is switched off on the server.' : 'Google Calendar is not configured on the server.');
  const calendarId = isCalendar(type) ? await connectedCalendarId(db, userId) : '';

  return db.transaction().execute(async (trx) => {
    if (isCalendar(type)) {
      const before = await trx.selectFrom('processing_jobs').select('status').where('id', '=', jobId).where('user_id', '=', userId).executeTakeFirst();
      if (before && before.status !== 'failed') throw notFailed(before.status as string);
      await prepareCalendarRetry(trx, userId, seen.record_id as string, jobId, calendarId, (seen.payload as CalendarJob).kind);
    }
    const job = await trx.selectFrom('processing_jobs').select(['status', 'job_type', 'source_id', 'payload', 'attempts', 'last_error_code'])
      .where('id', '=', jobId).where('user_id', '=', userId).forUpdate().executeTakeFirst();
    if (!job) throw new HttpError(404, 'job not found');
    if (job.status !== 'failed') throw notFailed(job.status as string);

    const message = messageFor(job as never, userId);
    const requestId = currentRequestId();
    const queue = isCalendar(type) ? queues.calendar : type === 'PROCESS_SOURCE' ? queues.processSource : queues.ingest;
    const msgId = await sendMessage(trx, queue, { ...message, job_id: jobId, request_id: requestId });
    const row = await trx.updateTable('processing_jobs')
      .set((eb) => ({
        status: 'queued', attempts: 0, last_error: null, last_error_code: null, next_retry_at: null, finished_at: null,
        payload: JSON.stringify(message), request_id: requestId, queue_msg_id: msgId, manual_retries: eb('manual_retries', '+', 1),
      }))
      .where('id', '=', jobId).where('user_id', '=', userId).returning([...JOB_COLUMNS]).executeTakeFirstOrThrow();
    if (!isCalendar(type)) {
      // The ingest consumer only works on a source that is `fetching`.
      await trx.updateTable('source_items').set({ status: type === 'PROCESS_SOURCE' ? 'queued' : 'fetching', status_detail: null })
        .where('id', '=', job.source_id).where('user_id', '=', userId).execute();
    }
    await trx.insertInto('action_logs').values({
      id: randomUUID(), user_id: userId, action: 'retry_job', target_type: 'processing_job', target_id: jobId, status: 'ok',
      request: JSON.stringify({ job_type: type, previous_error: job.last_error_code, attempts: job.attempts, request_id: requestId }),
    }).execute();
    return toJobView(row);
  });
}

const notFailed = (status: string) =>
  new HttpError(409, status === 'succeeded' ? 'This job already succeeded.' : 'This job is already queued or running.');
