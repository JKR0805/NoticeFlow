/**
 * Job lifecycle and manual retry: real HTTP, real Postgres + PGMQ (own *_test queues), fake Google and Telegram.
 * Covers retry exhaustion -> archive + failure row, 409 on an invalid state, transactional re-enqueue, and
 * "no duplicate Calendar event" after a sync that failed halfway.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { encryptToken } from '../../crypto/tokens.js';
import { createDb } from '../../db/client.js';
import type { QueueMessage, QueueName } from '../../queue/client.js';
import { processCalendarMessage, type CalendarDeps } from '../../queue/calendar.js';
import { processIngestMessage, type IngestDeps } from '../../queue/ingest.js';
import { createResultValidator, handleResultMessage } from '../../queue/results.js';
import { FakeGoogle } from '../../test/fakeGoogle.js';
import { fakePng } from '../../test/fakeGraph.js';
import { FakeTelegram } from '../../test/fakeTelegram.js';
import { readVisible } from '../../test/queueHelpers.js';
import { TEST_DB_URL, requireDb, testDbAvailable } from '../../test/testDb.js';
import type { ObjectStore } from '../../storage.js';
import { createCalendarClientFactory, tokenAad } from '../calendar/client.js';
import { CalendarApi, GOOGLE_ENDPOINTS, GoogleOAuth } from '../calendar/google.js';
import { requestCalendarCreate } from '../calendar/service.js';
import { TelegramClient } from '../telegram/client.js';
import { ingestMessage } from '../whatsapp/ingest.js';
import { retryJob } from './service.js';

const available = requireDb(await testDbAvailable('job_failures'));

const Q = { ingest: 'jobs_ingest_test', processSource: 'jobs_process_test', calendar: 'jobs_calendar_test' } as const satisfies Record<string, QueueName>;
const TG_OUT = 'jobs_tgout_test' as const;
const CAL = 'cal-1';

describe.skipIf(!available)('jobs: lifecycle and manual retry (integration)', () => {
  const { db, close } = createDb(TEST_DB_URL);
  const uid = randomUUID();
  const other = randomUUID();
  const key = randomBytes(32);
  const log = pino({ level: 'silent' });
  const store: ObjectStore = { put: async () => undefined, remove: async () => undefined, signedUrl: async (p) => p };
  let google: FakeGoogle;
  let tg: FakeTelegram;
  let calendar: CalendarDeps;
  let ingest: IngestDeps;
  let base = '';
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;

  const count = async (q: QueueName, kind: 'q' | 'a' = 'q') => Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(`pgmq.${kind}_${q}`)}`.execute(db)).rows[0]!.n);
  const job = (id: string) => db.selectFrom('processing_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const failures = (id: string) => db.selectFrom('job_failures').selectAll().where('job_id', '=', id).orderBy('created_at').execute();
  const link = (recordId: string) => db.selectFrom('calendar_links').selectAll().where('record_id', '=', recordId).executeTakeFirstOrThrow();
  const jobOfSource = async (sourceId: string) => (await db.selectFrom('processing_jobs').select('id').where('source_id', '=', sourceId).executeTakeFirstOrThrow()).id as string;

  async function api(method: string, path: string, token = 'good') {
    const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
  }
  /** Deliver whatever is queued, `rounds` times, ignoring the backoff (readVisible peeks with a zero timeout). */
  async function pump(q: QueueName, step: (m: QueueMessage) => Promise<void>, rounds = 1) {
    for (let i = 0; i < rounds; i++) {
      await sql`update ${sql.table(`pgmq.q_${q}`)} set vt = clock_timestamp()`.execute(db); // skip the backoff wait
      for (const m of await readVisible(db, q, 20)) await step(m);
    }
  }
  const pumpCalendar = (rounds = 1) => pump(Q.calendar, (m) => processCalendarMessage(calendar, m), rounds);
  const pumpIngest = (rounds = 1) => pump(Q.ingest, (m) => processIngestMessage(ingest, m), rounds);

  async function failedExtraction(owner = uid): Promise<{ sourceId: string; jobId: string }> {
    const sourceId = randomUUID();
    const jobId = randomUUID();
    await db.insertInto('source_items').values({ id: sourceId, user_id: owner, source_type: 'upload', subject: 'timetable.pdf', status: 'failed', status_detail: 'x' }).execute();
    await db.insertInto('processing_jobs').values({
      id: jobId, user_id: owner, source_id: sourceId, job_type: 'PROCESS_SOURCE', status: 'failed', attempts: 3, max_attempts: 3, last_error: 'the AI service timed out', last_error_code: 'provider_error', finished_at: new Date(),
    }).execute();
    return { sourceId, jobId };
  }
  async function approvedRecord(): Promise<string> {
    const sourceId = randomUUID();
    const id = randomUUID();
    await db.insertInto('source_items').values({ id: sourceId, user_id: uid, source_type: 'upload', subject: 'JOBTEST', status: 'extracted' }).execute();
    await db.insertInto('notice_records').values({
      id, user_id: uid, source_id: sourceId, record_type: 'exam', title: 'Operating Systems', timezone: 'Asia/Kolkata', applies_to: '{}', instructions: '[]', warnings: '[]', status: 'approved', start_at: '2027-01-14T04:00:00Z',
    }).execute();
    return id;
  }
  const calendarJobOf = async (recordId: string) => (await link(recordId)).current_job_id as string;
  const result = (sourceId: string, jobId: string, extra: object) => ({ job_id: jobId, source_id: sourceId, user_id: uid, schema_version: '1.1', records: [], ...extra });
  const applyResult = (message: unknown, readCount = 1) => handleResultMessage({ db, log, validate: createResultValidator(), telegramQueue: TG_OUT }, { msgId: '999999999', readCount, message });

  beforeAll(async () => {
    for (const u of [uid, other]) await sql`insert into auth.users (id, email, aud, role) values (${u}::uuid, ${`jobtest-${u}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db);
    for (const q of [...Object.values(Q), TG_OUT]) await sql`select pgmq.create(${q})`.execute(db);
    await db.insertInto('oauth_tokens').values({ user_id: uid, provider: 'google', refresh_token_enc: encryptToken('rt-secret-1', key, tokenAad(uid), 1), key_version: 1, scopes: ['s'] }).execute();
    await db.insertInto('integrations').values({ user_id: uid, kind: 'google_calendar', enabled: true, config: JSON.stringify({ calendar_id: CAL }) }).execute();
    tg = new FakeTelegram();
    server = createApp({
      cfg: { WEB_ORIGIN: 'http://x', ALLOWED_USER_ID: uid, AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20), MAX_FILE_SIZE_MB: 20, WHATSAPP_WEBHOOK_ENABLED: false } as never,
      db, store, jobQueues: Q, telegram: new TelegramClient(tg.token, tg.fetch), google: {} as never,
      verifyJwt: async (t) => { if (t === 'good') return uid; throw new Error('bad'); },
    }).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    google = new FakeGoogle();
    tg = new FakeTelegram();
    const oauth = new GoogleOAuth({ clientId: 'c', clientSecret: 's', redirectUri: 'http://x/cb', scope: 's' }, google.fetch, GOOGLE_ENDPOINTS);
    calendar = { db, log, queue: Q.calendar, getCalendar: createCalendarClientFactory(db, oauth, { 1: key }, (t) => new CalendarApi(t, google.fetch)) };
    ingest = { db, log, store, maxBytes: 1e6, queues: Q, telegramQueue: TG_OUT, telegram: new TelegramClient(tg.token, tg.fetch) };
    for (const q of [...Object.values(Q), TG_OUT]) {
      await sql`select pgmq.purge_queue(${q})`.execute(db);
      await sql`delete from ${sql.table(`pgmq.a_${q}`)}`.execute(db);
    }
    await db.deleteFrom('source_items').where('user_id', 'in', [uid, other]).execute();
    await db.deleteFrom('action_logs').where('user_id', '=', uid).execute();
  });
  afterAll(async () => {
    server.close();
    for (const u of [uid, other]) await sql`delete from auth.users where id = ${u}::uuid`.execute(db);
    for (const q of [...Object.values(Q), TG_OUT]) await sql`select pgmq.drop_queue(${q})`.execute(db).catch(() => undefined);
    await close();
  });

  // ------------------------------------------------------------------ exhaustion -> archive

  it('calendar: reports retrying with a next attempt, then archives with a failure row after the last attempt', async () => {
    const recordId = await approvedRecord();
    await requestCalendarCreate(db, uid, [recordId], { queue: Q.calendar });
    const jobId = await calendarJobOf(recordId);
    expect(await job(jobId)).toMatchObject({ status: 'queued', attempts: 0, max_attempts: 5, record_id: recordId });
    google.failNext('POST', /\/events$/, 'http500', 100);

    await pumpCalendar();
    const { body } = await api('GET', `/api/jobs/${jobId}`);
    expect(body.job).toMatchObject({ status: 'retrying', attempt_count: 1, max_attempts: 5, last_error_code: 'google_unavailable' });
    expect(Date.parse(body.job.next_retry_at)).toBeGreaterThan(0);

    await pumpCalendar(4); // attempts 2..5; the fifth is dead-lettered at once
    expect((await api('GET', `/api/jobs/${jobId}`)).body.job).toMatchObject({ status: 'failed_archived', attempt_count: 5, next_retry_at: null });
    expect(await count(Q.calendar)).toBe(0);
    expect(await count(Q.calendar, 'a')).toBe(1);
    const [f, ...rest] = await failures(jobId);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ queue: Q.calendar, record_id: recordId, attempts: 5, error_code: 'google_unavailable' });
    const archived = await sql<{ msg_id: string }>`select msg_id::text from ${sql.table(`pgmq.a_${Q.calendar}`)}`.execute(db);
    expect(String(f!.queue_msg_id)).toBe(archived.rows[0]!.msg_id); // the failure row points at the archived message
  });

  it('telegram download: exhaustion fails the notice, and a retry fetches the file and hands it to extraction', async () => {
    tg.files.set('FILE1', { bytes: fakePng('jobs'), downloadStatus: 500 });
    await ingestMessage(db, uid, ['1'], { id: `m-${randomUUID()}`, from: '1', timestamp: null, type: 'photo', kind: 'media', text: null, media: { id: 'FILE1', filename: null } } as never, Q, 'telegram');
    const src = await db.selectFrom('source_items').select('id').where('user_id', '=', uid).executeTakeFirstOrThrow();
    const jobId = await jobOfSource(src.id);
    await pumpIngest(5);
    expect(await job(jobId)).toMatchObject({ status: 'failed', attempts: 5 });
    expect(await failures(jobId)).toHaveLength(1);
    expect(await count(Q.ingest, 'a')).toBe(1);

    tg.files.get('FILE1')!.downloadStatus = 200;
    expect((await api('POST', `/api/jobs/${jobId}/retry`)).status).toBe(202);
    expect((await db.selectFrom('source_items').select('status').where('id', '=', src.id).executeTakeFirstOrThrow()).status).toBe('fetching');
    await pumpIngest();
    expect((await job(jobId)).status).toBe('succeeded');
    expect(await count(Q.processSource)).toBe(1); // exactly one extraction job follows
    expect((await db.selectFrom('source_items').select('status').where('id', '=', src.id).executeTakeFirstOrThrow()).status).toBe('queued');
  });

  it('extraction: a failed result from the worker is stored with its code; a result that cannot be saved is not lost silently', async () => {
    const a = await failedExtraction();
    await db.updateTable('processing_jobs').set({ status: 'running' }).where('id', '=', a.jobId).execute();
    await applyResult(result(a.sourceId, a.jobId, { status: 'failed', error: 'the page could not be read', error_code: 'unreadable' }));
    expect(await failures(a.jobId)).toMatchObject([{ error_code: 'unreadable', error_message: 'the page could not be read', queue: 'process_source' }]);

    const b = await failedExtraction();
    await db.updateTable('processing_jobs').set({ status: 'running' }).where('id', '=', b.jobId).execute();
    await applyResult(result(b.sourceId, b.jobId, { status: 'complete' }), 6); // delivered more often than allowed
    expect(await job(b.jobId)).toMatchObject({ status: 'failed', last_error_code: 'result_not_saved' });
    expect((await failures(b.jobId))[0]).toMatchObject({ queue: 'extraction_results' });
  });

  it('a second result for a finished job is dropped, so a slow worker cannot duplicate the drafts', async () => {
    const { sourceId, jobId } = await failedExtraction();
    await db.updateTable('processing_jobs').set({ status: 'running' }).where('id', '=', jobId).execute();
    const record = { record_type: 'exam', title: 'DBMS', timezone: 'Asia/Kolkata', is_all_day: false, evidence: [], warnings: [] };
    await applyResult(result(sourceId, jobId, { status: 'complete', records: [record] }));
    await applyResult(result(sourceId, jobId, { status: 'complete', records: [record] }));
    await applyResult(result(sourceId, jobId, { status: 'failed', error: 'late' }));
    expect(await db.selectFrom('notice_records').select('id').where('source_id', '=', sourceId).execute()).toHaveLength(1);
    expect((await job(jobId)).status).toBe('succeeded');
  });

  // ------------------------------------------------------------------ 409s and ownership

  it.each([['queued', /already queued or running/], ['running', /already queued or running/], ['succeeded', /already succeeded/], ['waiting_quota', /already queued or running/]])(
    'refuses to retry a %s job with 409 and changes nothing', async (status, message) => {
      const { jobId } = await failedExtraction();
      await db.updateTable('processing_jobs').set({ status }).where('id', '=', jobId).execute();
      const res = await api('POST', `/api/jobs/${jobId}/retry`);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(message);
      expect(await count(Q.processSource)).toBe(0);
      expect((await job(jobId)).status).toBe(status);
    });

  it("needs sign-in, hides other users' jobs, and rejects a malformed id", async () => {
    const theirs = await failedExtraction(other);
    expect((await api('POST', `/api/jobs/${theirs.jobId}/retry`)).status).toBe(404);
    expect((await api('GET', `/api/jobs/${theirs.jobId}`)).status).toBe(404);
    expect((await api('POST', `/api/jobs/${theirs.jobId}/retry`, 'nope')).status).toBe(401);
    expect((await api('POST', '/api/jobs/not-a-uuid/retry')).status).toBe(400);
    expect((await job(theirs.jobId)).status).toBe('failed');
  });

  it('refuses a job whose channel is switched off, instead of queueing it for nobody', async () => {
    const { jobId } = await failedExtraction();
    await db.updateTable('processing_jobs').set({ job_type: 'FETCH_WHATSAPP_MEDIA' }).where('id', '=', jobId).execute();
    const res = await api('POST', `/api/jobs/${jobId}/retry`);
    expect(res).toMatchObject({ status: 409, body: { error: expect.stringMatching(/switched off/) } });
    expect((await job(jobId)).status).toBe('failed');
  });

  // ------------------------------------------------------------------ valid retry

  it('re-queues in one transaction: state reset, audit entry, one message with a fresh request id, failure history kept', async () => {
    const { sourceId, jobId } = await failedExtraction();
    const res = await fetch(`${base}/api/jobs/${jobId}/retry`, { method: 'POST', headers: { Authorization: 'Bearer good', 'X-Request-Id': 'trace-me-12345' } });
    expect(res.status).toBe(202);
    expect(res.headers.get('x-request-id')).toBe('trace-me-12345');
    expect(((await res.json()) as any).job).toMatchObject({ status: 'queued', attempt_count: 0, last_error_message: null, manual_retries: 1 });

    const [msg, ...more] = await readVisible(db, Q.processSource);
    expect(more).toEqual([]);
    expect(msg!.message).toEqual({ job_id: jobId, source_id: sourceId, user_id: uid, job_type: 'PROCESS_SOURCE', schema_version: '1.1', request_id: 'trace-me-12345' });
    expect(String((await job(jobId)).queue_msg_id)).toBe(msg!.msgId);
    expect(await db.selectFrom('source_items').select(['status', 'status_detail']).where('id', '=', sourceId).executeTakeFirst()).toEqual({ status: 'queued', status_detail: null });
    const audit = await db.selectFrom('action_logs').select(['action', 'request']).where('target_id', '=', jobId).execute();
    expect(audit).toEqual([{ action: 'retry_job', request: { job_type: 'PROCESS_SOURCE', previous_error: 'provider_error', attempts: 3, request_id: 'trace-me-12345' } }]);
  });

  it('ten simultaneous clicks enqueue exactly one job', async () => {
    const { jobId } = await failedExtraction();
    const statuses = (await Promise.all(Array.from({ length: 10 }, () => api('POST', `/api/jobs/${jobId}/retry`)))).map((r) => r.status).sort();
    expect(statuses).toEqual([202, ...Array(9).fill(409)]);
    expect(await count(Q.processSource)).toBe(1);
  });

  it('rolls everything back when the message cannot be queued', async () => {
    const { sourceId, jobId } = await failedExtraction();
    await expect(retryJob(db, uid, jobId, { queues: { ...Q, processSource: 'missing_queue_test' } })).rejects.toThrow();
    expect(await job(jobId)).toMatchObject({ status: 'failed', manual_retries: 0 });
    expect((await db.selectFrom('source_items').select('status').where('id', '=', sourceId).executeTakeFirstOrThrow()).status).toBe('failed');
    expect(await db.selectFrom('action_logs').select('id').where('target_id', '=', jobId).execute()).toEqual([]);
  });

  // ------------------------------------------------------------------ calendar retries

  /** Google applied the insert, the reply was lost, and every later attempt failed too. */
  async function midSyncFailure() {
    const recordId = await approvedRecord();
    await requestCalendarCreate(db, uid, [recordId], { queue: Q.calendar });
    google.failNext('POST', /\/events$/, 'lost-reply', 1);
    await pumpCalendar();
    google.failNext('POST', /\/events$/, 'http500', 4);
    await pumpCalendar(4);
    expect(google.eventsOn(CAL)).toHaveLength(1); // it exists in Google although we think it failed
    expect(await link(recordId)).toMatchObject({ sync_status: 'failed' });
    return { recordId, jobId: await calendarJobOf(recordId) };
  }

  it('ZERO DUPLICATES: retrying a sync that failed after Google created the event adopts that event', async () => {
    const { recordId, jobId } = await midSyncFailure();
    const clicks = await Promise.all([1, 2, 3].map(() => api('POST', `/api/jobs/${jobId}/retry`)));
    expect(clicks.map((c) => c.status).sort()).toEqual([202, 409, 409]);
    const queued = (await sql<{ message: { source_id?: string } }>`select message from ${sql.table(`pgmq.q_${Q.calendar}`)}`.execute(db)).rows;
    expect(queued.map((q) => q.message.source_id)).toEqual([(await job(jobId)).source_id]); // the logs name the notice in every stage
    await pumpCalendar();
    expect(google.eventsOn(CAL)).toHaveLength(1);
    expect(await link(recordId)).toMatchObject({ sync_status: 'synced', etag: google.eventsOn(CAL)[0]!.etag });
    expect((await job(jobId)).status).toBe('succeeded');
    expect((await db.selectFrom('approvals').select('note').where('record_id', '=', recordId).where('note', 'is not', null).execute())).toEqual([{ note: 'manual retry' }]);
  });

  it('"Add to calendar" and "Retry" pressed together queue one sync, and the replaced job cannot be retried later', async () => {
    const { recordId, jobId } = await midSyncFailure();
    await Promise.allSettled([api('POST', `/api/jobs/${jobId}/retry`), requestCalendarCreate(db, uid, [recordId], { queue: Q.calendar })]);
    expect(await count(Q.calendar)).toBe(1);
    await pumpCalendar();
    google.events.clear();

    const second = await midSyncFailure();
    await requestCalendarCreate(db, uid, [second.recordId], { queue: Q.calendar });
    expect((await api('POST', `/api/jobs/${second.jobId}/retry`))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/newer/i) } });
  });

  it('does not sync a record whose approval is gone', async () => {
    const { recordId, jobId } = await midSyncFailure();
    await db.updateTable('notice_records').set({ status: 'rejected' }).where('id', '=', recordId).execute();
    expect((await api('POST', `/api/jobs/${jobId}/retry`))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/no longer approved/) } });
    expect(await count(Q.calendar)).toBe(0);
    expect((await link(recordId)).sync_status).toBe('failed');
  });

  it('a stale delivery of a finished job does not touch its outcome', async () => {
    const recordId = await approvedRecord();
    await requestCalendarCreate(db, uid, [recordId], { queue: Q.calendar });
    const [msg] = await readVisible(db, Q.calendar);
    await processCalendarMessage(calendar, msg!);
    expect((await link(recordId)).sync_status).toBe('synced');
    await processCalendarMessage(calendar, { ...msg!, readCount: 6 }); // would otherwise be dead-lettered as failed
    expect((await link(recordId)).sync_status).toBe('synced');
    expect(google.eventsOn(CAL)).toHaveLength(1);
  });

  // ------------------------------------------------------------------ lists

  it('the failed list shows what needs action and drops it once retried; the notice keeps its own job state', async () => {
    const { sourceId, jobId } = await failedExtraction();
    const cal = await midSyncFailure();
    const list = (await api('GET', '/api/jobs/failed')).body.jobs;
    expect(list.map((j: any) => j.id).sort()).toEqual([jobId, cal.jobId].sort());
    expect(list.find((j: any) => j.id === cal.jobId)).toMatchObject({ title: 'Operating Systems', job_type: 'CALENDAR_CREATE' });

    await api('POST', `/api/jobs/${jobId}/retry`);
    expect((await api('GET', '/api/jobs/failed')).body.jobs.map((j: any) => j.id)).toEqual([cal.jobId]);
    const sources = (await api('GET', '/api/sources')).body.sources;
    expect(sources.find((s: any) => s.id === sourceId).job).toMatchObject({ id: jobId, status: 'queued' });
    const calSource = (await job(cal.jobId)).source_id;
    expect(sources.find((s: any) => s.id === calSource).job).toBeNull(); // a calendar job is not the notice's progress
    const detail = (await api('GET', `/api/sources/${calSource}`)).body;
    expect(detail.records[0].calendar.job).toMatchObject({ id: cal.jobId, status: 'failed_archived' });
  });

  it('never exposes links, tokens or stack traces from an old error text', async () => {
    const { jobId } = await failedExtraction();
    await db.updateTable('processing_jobs').set({ last_error: 'GET https://x.supabase.co/object/sign/a?token=eyJabc failed for bearer abcdefghijklmnop\n  at foo (bar.ts:1)' }).where('id', '=', jobId).execute();
    const text = JSON.stringify((await api('GET', `/api/jobs/${jobId}`)).body);
    expect(text).not.toMatch(/eyJabc|supabase|abcdefghijklmnop|bar\.ts/);
  });
});
