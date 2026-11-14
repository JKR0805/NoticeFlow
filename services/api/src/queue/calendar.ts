import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import type { CalendarClientFactory } from '../modules/calendar/client.js';
import { NoDateError, buildEvent } from '../modules/calendar/eventMapping.js';
import {
  EventNotFoundError, GoogleAuthError, GoogleRequestError, PreconditionFailedError, type GoogleEvent,
} from '../modules/calendar/google.js';
import { EVENT_COLUMNS } from '../modules/calendar/service.js';
import { archiveMessage, deleteMessage, readMessages, setVisibility, type QueueMessage, type QueueName } from './client.js';
import { backoffSeconds, decide } from './retry.js';

const MAX_ATTEMPTS = 5;
const VISIBILITY_SECONDS = 120;

const jobSchema = z.object({
  kind: z.enum(['create', 'patch', 'refresh']),
  record_id: z.string().uuid(),
  user_id: z.string().uuid(),
  force: z.boolean().optional(),
});
type Job = z.infer<typeof jobSchema>;

export interface CalendarDeps { db: Db; log: Logger; getCalendar: CalendarClientFactory; queue?: QueueName }

const REVOKED = 'Google access was revoked or has expired. Reconnect Google Calendar and try again.';

interface Outcome {
  sync_status: 'synced' | 'failed' | 'conflict';
  last_error?: string | null;
  etag?: string | null;
  last_synced_version?: number;
  eventId?: string;
}

/** One transaction: update the link AND record what happened (never any token or event body). */
async function settle(db: Db, job: Job, linkId: string, outcome: Outcome) {
  await db.transaction().execute(async (trx) => {
    const set: Record<string, unknown> = { sync_status: outcome.sync_status, last_error: outcome.last_error ?? null };
    if (outcome.etag !== undefined) set.etag = outcome.etag;
    if (outcome.last_synced_version !== undefined) set.last_synced_version = outcome.last_synced_version;
    await trx.updateTable('calendar_links').set(set).where('id', '=', linkId).where('user_id', '=', job.user_id).execute();
    await trx.insertInto('action_logs').values({
      id: randomUUID(), user_id: job.user_id, action: `calendar_${job.kind}`, target_type: 'notice_record', target_id: job.record_id,
      status: outcome.sync_status === 'synced' ? 'ok' : outcome.sync_status,
      response: JSON.stringify({ event_id: outcome.eventId ?? null, etag: outcome.etag ?? null, error: outcome.last_error ?? null }),
    }).execute();
  });
}

/** What version of the record does the event on Google actually reflect? (our own marker on the event) */
const versionOnGoogle = (e: GoogleEvent): number => Number(e.extendedProperties?.private?.noticeflowVersion ?? 0) || 0;

async function run(deps: CalendarDeps, job: Job) {
  const { db } = deps;
  const record = await db.selectFrom('notice_records').select([...EVENT_COLUMNS]).where('id', '=', job.record_id).where('user_id', '=', job.user_id).executeTakeFirst();
  const link = await db.selectFrom('calendar_links').select(['id', 'google_calendar_id', 'google_event_id', 'etag']).where('record_id', '=', job.record_id).where('user_id', '=', job.user_id).executeTakeFirst();
  if (!record || !link) return; // the record or link is gone: nothing to do
  const linkId = link.id as string;
  const eventId = link.google_event_id as string;
  const { api, calendarId } = await deps.getCalendar(job.user_id);

  if (job.kind === 'refresh') {
    try {
      const e = await api.getEvent(calendarId, eventId);
      await settle(db, job, linkId, { sync_status: 'synced', etag: e.etag, last_synced_version: versionOnGoogle(e) || Number(record.version), eventId });
    } catch (err) {
      if (!(err instanceof EventNotFoundError)) throw err;
      await settle(db, job, linkId, { sync_status: 'failed', last_error: 'The event no longer exists in Google Calendar.', eventId });
    }
    return;
  }

  // Never sync a record that is no longer approved (it may have been edited into a rejected state meanwhile).
  if (record.status !== 'approved') {
    await settle(db, job, linkId, { sync_status: 'failed', last_error: 'The record is no longer approved.', eventId });
    return;
  }
  const body = buildEvent(record as never);
  const version = Number(record.version);

  if (job.kind === 'create') {
    const res = await api.insertEvent(calendarId, eventId, body);
    if (res.created) {
      await settle(db, job, linkId, { sync_status: 'synced', etag: res.event.etag, last_synced_version: version, eventId });
      return;
    }
    // 409: the id exists. Almost always an earlier attempt whose reply was lost. Verify it is ours, then adopt it.
    const existing = await api.getEvent(calendarId, eventId);
    if (existing.extendedProperties?.private?.noticeflowRecordId !== record.id) {
      await settle(db, job, linkId, { sync_status: 'failed', last_error: 'An unrelated event already uses this id in Google Calendar.', eventId });
      return;
    }
    // Record how fresh the Google copy really is: if the record was edited since, the UI offers "update event".
    await settle(db, job, linkId, { sync_status: 'synced', etag: existing.etag, last_synced_version: versionOnGoogle(existing) || version, eventId });
    return;
  }

  // patch
  try {
    const updated = await api.patchEvent(calendarId, eventId, body, job.force ? undefined : (link.etag as string | null) ?? undefined);
    await settle(db, job, linkId, { sync_status: 'synced', etag: updated.etag, last_synced_version: version, eventId });
  } catch (err) {
    if (err instanceof PreconditionFailedError) {
      await settle(db, job, linkId, { sync_status: 'conflict', last_error: 'This event was changed in Google Calendar after NoticeFlow last synced it.', eventId });
    } else if (err instanceof EventNotFoundError) {
      await settle(db, job, linkId, { sync_status: 'conflict', last_error: 'This event was deleted in Google Calendar.', eventId });
    } else {
      throw err;
    }
  }
}

/** Permanent problems fail the link at once with a readable reason; anything else is retried. */
function permanentReason(err: unknown): string | null {
  if (err instanceof GoogleAuthError) return REVOKED;
  if (err instanceof NoDateError) return err.message;
  if (err instanceof GoogleRequestError) return `Google Calendar refused the request (${err.status}).`;
  return null;
}

async function failLink(db: Db, job: Job, reason: string) {
  const link = await db.selectFrom('calendar_links').select('id').where('record_id', '=', job.record_id).where('user_id', '=', job.user_id).executeTakeFirst();
  if (link) await settle(db, job, link.id as string, { sync_status: 'failed', last_error: reason });
}

export async function handleCalendarMessage(deps: CalendarDeps, msg: QueueMessage): Promise<void> {
  const { db, log } = deps;
  const QUEUE = deps.queue ?? 'calendar_actions';
  const parsed = jobSchema.safeParse(msg.message);
  if (!parsed.success) {
    log.error({ msgId: msg.msgId }, 'invalid calendar job; archiving');
    await archiveMessage(db, QUEUE, msg.msgId);
    return;
  }
  const job = parsed.data;

  if (decide(msg.readCount, MAX_ATTEMPTS) === 'dead_letter') {
    log.error({ msgId: msg.msgId, recordId: job.record_id }, 'calendar job exceeded max attempts');
    await failLink(db, job, 'Google Calendar could not be reached after several tries. Try again later.');
    await archiveMessage(db, QUEUE, msg.msgId);
    return;
  }

  try {
    await run(deps, job);
  } catch (err) {
    const reason = permanentReason(err);
    if (!reason) throw err; // transient/unknown: the consumer loop backs off and retries
    log.warn({ recordId: job.record_id, kind: job.kind }, 'calendar job failed permanently');
    await failLink(db, job, reason);
  }
  await deleteMessage(db, QUEUE, msg.msgId);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

export async function runCalendarConsumer(deps: CalendarDeps, signal: AbortSignal, pollMs = 2000): Promise<void> {
  deps.log.info('calendar_actions consumer started');
  while (!signal.aborted) {
    let messages: QueueMessage[] = [];
    try {
      messages = await readMessages(deps.db, deps.queue ?? 'calendar_actions', VISIBILITY_SECONDS, 5);
    } catch (err) {
      deps.log.error({ err }, 'failed to read calendar_actions');
    }
    for (const msg of messages) {
      try {
        await handleCalendarMessage(deps, msg);
      } catch (err) {
        deps.log.warn({ err: (err as Error).message, msgId: msg.msgId }, 'calendar job failed; will retry');
        await setVisibility(deps.db, deps.queue ?? 'calendar_actions', msg.msgId, backoffSeconds(msg.readCount)).catch(() => undefined);
      }
    }
    if (messages.length === 0) await sleep(pollMs, signal);
  }
}
