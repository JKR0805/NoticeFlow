import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/client.js';
import { sendMessage, type QueueName } from '../../queue/client.js';
import { HttpError } from '../records/service.js';
import { NoDateError, buildEvent, eventIdForRecord } from './eventMapping.js';

/**
 * Calendar approvals (plan §15, CLAUDE.md invariants 1 and 2).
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

async function connectedCalendarId(db: Db, userId: string): Promise<string> {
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

export async function requestCalendarCreate(db: Db, userId: string, recordIds: string[], opts: QueueOpt = {}): Promise<RequestResult> {
  const queue = opts.queue ?? 'calendar_actions';
  const unique = [...new Set(recordIds)];
  const calendarId = await connectedCalendarId(db, userId);
  return db.transaction().execute(async (trx) => {
    const records = await trx.selectFrom('notice_records').select([...EVENT_COLUMNS]).where('user_id', '=', userId).where('id', 'in', unique).forUpdate().execute();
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
      await sendMessage(trx, queue, { kind: 'create', record_id: id, user_id: userId } satisfies CalendarJob);
      queued.push(id);
    }
    return { queued, skipped };
  });
}

export async function requestCalendarUpdate(db: Db, userId: string, recordId: string, opts: QueueOpt = {}): Promise<RequestResult> {
  const queue = opts.queue ?? 'calendar_actions';
  return db.transaction().execute(async (trx) => {
    const r = await trx.selectFrom('notice_records').select(['id', 'status', 'version']).where('user_id', '=', userId).where('id', '=', recordId).forUpdate().executeTakeFirst();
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
    await sendMessage(trx, queue, { kind: 'patch', record_id: recordId, user_id: userId } satisfies CalendarJob);
    return { queued: [recordId], skipped: [] };
  });
}

export type Resolution = 'overwrite_google' | 'keep_google';

/** The event was changed (or deleted) in Google since we last synced. The user chooses which side wins. */
export async function resolveCalendarConflict(db: Db, userId: string, recordId: string, resolution: Resolution, opts: QueueOpt = {}): Promise<void> {
  const queue = opts.queue ?? 'calendar_actions';
  await db.transaction().execute(async (trx) => {
    const link = await trx.selectFrom('calendar_links').select(['id', 'sync_status']).where('user_id', '=', userId).where('record_id', '=', recordId).forUpdate().executeTakeFirst();
    if (!link) throw new HttpError(404, 'no calendar link for this record');
    if (link.sync_status !== 'conflict') throw new HttpError(409, 'there is no conflict to resolve');
    await trx.updateTable('calendar_links').set({ sync_status: 'pending', last_error: null }).where('id', '=', link.id).where('user_id', '=', userId).execute();
    if (resolution === 'overwrite_google') {
      await trx.insertInto('approvals').values({ id: randomUUID(), user_id: userId, record_id: recordId, action: 'approve_calendar_update', note: 'overwrite the changes made in Google Calendar' }).execute();
      await sendMessage(trx, queue, { kind: 'patch', record_id: recordId, user_id: userId, force: true } satisfies CalendarJob);
    } else {
      // Keep Google's version: do not write to Google at all, just re-read its current state (and etag).
      await sendMessage(trx, queue, { kind: 'refresh', record_id: recordId, user_id: userId } satisfies CalendarJob);
    }
  });
}
