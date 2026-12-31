import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/client.js';
import type { Transaction } from 'kysely';
import type { QueueName } from '../../queue/client.js';
import { enqueueJob } from '../../queue/jobs.js';
import { HttpError } from '../records/service.js';
import { NoDateError, buildEvent, eventIdForRecord } from './eventMapping.js';

/**
 * Calendar approvals (plan §15: explicit approval, separate from record approval).
 *
 * Adding a record to Calendar is a SEPARATE explicit approval from approving the record. Each request
 * below writes an `approvals` row (the audit trail) and enqueues the job in the SAME transaction, so a
 * Calendar action can never be queued without a recorded approval, and nothing talks to Google here.
 */

export type CalendarJobKind = 'create' | 'patch' | 'refresh';
export interface CalendarJob { kind: CalendarJobKind; record_id: string; user_id: string; force?: boolean }

export interface RequestResult { queued: string[]; skipped: { id: string; reason: string }[] }

export const EVENT_COLUMNS = [
  'id', 'record_type', 'title', 'description', 'subject_or_course', 'location', 'instructions', 'timezone', 'version', 'status',
  'start_at', 'start_date', 'end_at', 'end_date', 'due_at', 'due_date', 'is_all_day',
] as const;

export async function connectedCalendarId(db: Db, userId: string): Promise<string> {
  const row = await db
    .selectFrom('integrations')
    .select('config')
    .where('user_id', '=', userId)
    .where('kind', '=', 'google_calendar')
    .where('enabled', '=', true)
    .executeTakeFirst();
  const id = (row?.config as { calendar_id?: string } | undefined)?.calendar_id;
  if (!id) throw new HttpError(409, 'Connect Google Calendar first.');
  return id;
}

export interface QueueOpt { queue?: QueueName }

const JOB_TYPE = { create: 'CALENDAR_CREATE', patch: 'CALENDAR_PATCH', refresh: 'CALENDAR_REFRESH' } as const;

/** Queue one Calendar job and make it the link's current job, in the caller's transaction. */
async function queueCalendarJob(trx: Transaction<any>, queue: QueueName, sourceId: string, job: CalendarJob): Promise<void> {
  const jobId = await enqueueJob(trx, { userId: job.user_id, sourceId, recordId: job.record_id, type: JOB_TYPE[job.kind], queue, message: { ...job, source_id: sourceId } }); // source_id: lets the logs follow the notice
  await trx.updateTable('calendar_links').set({ current_job_id: jobId }).where('record_id', '=', job.record_id).where('user_id', '=', job.user_id).execute();
}

export async function requestCalendarCreate(db: Db, userId: string, recordIds: string[], opts: QueueOpt = {}): Promise<RequestResult> {
  const queue = opts.queue ?? 'calendar_actions';
  const unique = [...new Set(recordIds)];
  const calendarId = await connectedCalendarId(db, userId);
  return db.transaction().execute(async (trx) => {
    const records = await trx.selectFrom('notice_records').select([...EVENT_COLUMNS, 'source_id']).where('user_id', '=', userId).where('id', 'in', unique).forUpdate().execute();
    const links = await trx.selectFrom('calendar_links').select(['id', 'record_id', 'sync_status']).where('user_id', '=', userId).where('record_id', 'in', unique).forUpdate().execute();
    const byRecord = new Map(records.map((r) => [r.id as string, r]));
    const linkOf = new Map(links.map((l) => [l.record_id as string, l]));

    const queued: string[] = [];
    const skipped: RequestResult['skipped'] = [];
    for (const id of unique) {
      const r = byRecord.get(id);
      if (!r) { skipped.push({ id, reason: 'not found' }); continue; }
      if (r.status !== 'approved') { skipped.push({ id, reason: 'approve the record first' }); continue; }
      try {
        buildEvent(r as never);
      } catch (e) {
        if (e instanceof NoDateError) { skipped.push({ id, reason: 'no date' }); continue; }
        throw e;
      }
      const link = linkOf.get(id);
      if (link && link.sync_status !== 'failed') {
        skipped.push({ id, reason: link.sync_status === 'pending' ? 'already queued' : 'already on the calendar' });
        continue;
      }
      if (link) {
        // Retrying a failed sync: same link row, same deterministic event id.
        await trx.updateTable('calendar_links').set({ sync_status: 'pending', last_error: null, google_calendar_id: calendarId }).where('id', '=', link.id).where('user_id', '=', userId).execute();
      } else {
        await trx.insertInto('calendar_links').values({
          id: randomUUID(), record_id: id, user_id: userId, google_calendar_id: calendarId, google_event_id: eventIdForRecord(id),
          sync_status: 'pending', idempotency_key: `${id}:${r.version}:create`,
        }).execute();
      }
      await trx.insertInto('approvals').values({ id: randomUUID(), user_id: userId, record_id: id, action: 'approve_calendar_create' }).execute();
      await queueCalendarJob(trx, queue, r.source_id as string, { kind: 'create', record_id: id, user_id: userId });
      queued.push(id);
    }
    return { queued, skipped };
  });
}

export async function requestCalendarUpdate(db: Db, userId: string, recordId: string, opts: QueueOpt = {}): Promise<RequestResult> {
  const queue = opts.queue ?? 'calendar_actions';
  return db.transaction().execute(async (trx) => {
    const r = await trx.selectFrom('notice_records').select(['id', 'source_id', 'status', 'version']).where('user_id', '=', userId).where('id', '=', recordId).forUpdate().executeTakeFirst();
    if (!r) throw new HttpError(404, 'record not found');
    const link = await trx.selectFrom('calendar_links').select(['id', 'sync_status', 'last_synced_version']).where('user_id', '=', userId).where('record_id', '=', recordId).forUpdate().executeTakeFirst();
    const skip = (reason: string): RequestResult => ({ queued: [], skipped: [{ id: recordId, reason }] });
    if (r.status !== 'approved') return skip('approve the record first');
    if (!link) return skip('not on the calendar yet');
    if (link.sync_status === 'pending') return skip('a sync is already in progress');
    if (link.sync_status === 'conflict') return skip('resolve the conflict first');
    if (link.sync_status === 'failed') return skip('the last sync failed; add it to the calendar again');
    if (Number(link.last_synced_version) >= Number(r.version)) return skip('the calendar event is already up to date');

    await trx.updateTable('calendar_links').set({ sync_status: 'pending', last_error: null }).where('id', '=', link.id).where('user_id', '=', userId).execute();
    await trx.insertInto('approvals').values({ id: randomUUID(), user_id: userId, record_id: recordId, action: 'approve_calendar_update' }).execute();
    await queueCalendarJob(trx, queue, r.source_id as string, { kind: 'patch', record_id: recordId, user_id: userId });
    return { queued: [recordId], skipped: [] };
  });
}

export type Resolution = 'overwrite_google' | 'keep_google';

/** The event was changed (or deleted) in Google since we last synced. The user chooses which side wins. */
export async function resolveCalendarConflict(db: Db, userId: string, recordId: string, resolution: Resolution, opts: QueueOpt = {}): Promise<void> {
  const queue = opts.queue ?? 'calendar_actions';
  await db.transaction().execute(async (trx) => {
    // Same lock order as every other Calendar path: the record first, then its link.
    const record = await trx.selectFrom('notice_records').select('source_id').where('user_id', '=', userId).where('id', '=', recordId).forUpdate().executeTakeFirst();
    if (!record) throw new HttpError(404, 'no calendar link for this record');
    const sourceId = record.source_id as string;
    const link = await trx.selectFrom('calendar_links').select(['id', 'sync_status']).where('user_id', '=', userId).where('record_id', '=', recordId).forUpdate().executeTakeFirst();
    if (!link) throw new HttpError(404, 'no calendar link for this record');
    if (link.sync_status !== 'conflict') throw new HttpError(409, 'there is no conflict to resolve');
    await trx.updateTable('calendar_links').set({ sync_status: 'pending', last_error: null }).where('id', '=', link.id).where('user_id', '=', userId).execute();
    if (resolution === 'overwrite_google') {
      await trx.insertInto('approvals').values({ id: randomUUID(), user_id: userId, record_id: recordId, action: 'approve_calendar_update', note: 'overwrite the changes made in Google Calendar' }).execute();
      await queueCalendarJob(trx, queue, sourceId, { kind: 'patch', record_id: recordId, user_id: userId, force: true });
    } else {
      // Keep Google's version: do not write to Google at all, just re-read its current state (and etag).
      await queueCalendarJob(trx, queue, sourceId, { kind: 'refresh', record_id: recordId, user_id: userId });
    }
  });
}
