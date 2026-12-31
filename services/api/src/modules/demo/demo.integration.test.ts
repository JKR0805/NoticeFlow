import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '../../db/client.js';
import { logger } from '../../logger.js';
import { processCalendarMessage } from '../../queue/calendar.js';
import { createResultValidator, handleResultMessage } from '../../queue/results.js';
import type { QueueName } from '../../queue/client.js';
import { readVisible } from '../../test/queueHelpers.js';
import { TEST_DB_URL, requireDb, testDbAvailable } from '../../test/testDb.js';
import { LIMITS, createDemoApp } from './app.js';
import { DemoCalendar } from './calendar.js';
import { assertDemoDatabase } from './config.js';
import { processDemoJob } from './processor.js';
import { DemoSessions, demoCalendarId } from './sessions.js';

const available = requireDb(await testDbAvailable('job_failures'));
const Q = { ingest: 'demo_ingest_test', processSource: 'demo_process_test', calendar: 'demo_calendar_test' } as const;
const RESULTS: QueueName = 'demo_results_test';

describe.skipIf(!available)('public demo (integration)', () => {
  const { db, close } = createDb(TEST_DB_URL);
  const calendar = new DemoCalendar();
  const sessions = new DemoSessions(db, calendar, { ttlMinutes: 60, maxSessions: 50 });
  const never = new AbortController().signal;
  const createdUsers: string[] = [];
  const start = (limits = { ...LIMITS, newSessions: 1000 }) => {
    const server = createDemoApp({ cfg: { TRUST_PROXY_HOPS: 0, WEB_DIST: '/nonexistent' }, db, sessions, calendar, queues: Q, limits }).listen(0);
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const { server, base } = start();

  async function visitor(at = base) {
    const res = await fetch(`${at}/api/demo/session`, { method: 'POST' });
    expect(res.status).toBe(201);
    const { token } = (await res.json()) as { token: string };
    const userId = token.split('.')[0]!;
    createdUsers.push(userId);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${at}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    const notice = async (subject: RegExp) => (await call('GET', '/api/sources')).body.sources.find((s: any) => subject.test(s.subject));
    return { token, userId, call, notice, detail: async (id: string) => (await call('GET', `/api/sources/${id}`)).body };
  }
  /** What the running server's consumers do, one message at a time. */
  async function extractOnce() {
    const [job] = await readVisible(db, Q.processSource);
    await processDemoJob({ db, log: logger, processingMs: 0, queue: Q.processSource, resultsQueue: RESULTS }, job!, never);
  }
  async function applyResult() {
    const [result] = await readVisible(db, RESULTS);
    await handleResultMessage({ db, log: logger, validate: createResultValidator(), queue: RESULTS }, result!);
  }
  async function syncOnce() {
    const [job] = await readVisible(db, Q.calendar);
    await processCalendarMessage({ db, log: logger, queue: Q.calendar, getCalendar: async (u) => ({ api: calendar, calendarId: demoCalendarId(u) }) }, job!);
  }

  beforeAll(async () => {
    for (const q of [...Object.values(Q), RESULTS]) await sql`select pgmq.create(${q}::text)`.execute(db);
  });
  afterAll(async () => {
    server.close();
    if (createdUsers.length) await db.deleteFrom('auth.users').where('id', 'in', createdUsers).execute();
    for (const q of [...Object.values(Q), RESULTS]) await sql`select pgmq.drop_queue(${q}::text)`.execute(db);
    await close();
  });

  it('opens with a full inbox: grounded records, date warnings, a conflict and a failed job', async () => {
    const v = await visitor();
    const { sources } = (await v.call('GET', '/api/sources')).body;
    expect(sources).toHaveLength(7);
    const ambiguous = await v.detail((await v.notice(/OS assignment/)).id);
    expect(ambiguous.records[0].warnings.map((w: any) => w.code)).toContain('ambiguous_day_month');
    expect(ambiguous.records[0].evidence[0]).toMatchObject({ attachment_id: ambiguous.attachments[0].id, quoted_text: expect.any(String) });
    const course = await v.detail((await v.notice(/Certification/)).id);
    expect(course.records.map((r: any) => r.calendar.sync_status).sort()).toEqual(['conflict', 'synced']);
    const failed = (await v.call('GET', '/api/jobs/failed')).body.jobs;
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: 'failed_archived', attempt_count: 3, max_attempts: 3 });
  });

  it('serves the original of a notice as a same-origin file', async () => {
    const v = await visitor();
    const d = await v.detail((await v.notice(/End semester/)).id);
    const { url } = (await v.call('GET', `/api/attachments/${d.attachments[0].id}/url`)).body;
    expect(url).toBe('/api/demo/files/timetable');
    const file = await fetch(base + url);
    expect(file.headers.get('content-type')).toBe('application/pdf');
    expect(file.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect((await fetch(`${base}/api/demo/files/..%2Fseed.json`)).status).toBe(404);
  });

  it('retries the failed notice through the queue and produces its records', async () => {
    const v = await visitor();
    const [job] = (await v.call('GET', '/api/jobs/failed')).body.jobs;
    expect((await v.call('POST', `/api/jobs/${job.id}/retry`)).status).toBe(202);
    expect((await v.call('POST', `/api/jobs/${job.id}/retry`)).status).toBe(409);
    await extractOnce();
    await applyResult();
    const d = await v.detail(job.source_id);
    expect(d.source.job.status).toBe('succeeded');
    expect(d.records).toHaveLength(4);
    expect(d.records.every((r: any) => r.status === 'draft')).toBe(true);
  });

  it('shows an automatic retry for the sample that times out once', async () => {
    const v = await visitor();
    const { source_id } = (await v.call('POST', '/api/demo/samples', { id: 'multipage' })).body;
    expect((await v.call('POST', '/api/demo/samples', { id: 'multipage' })).body).toMatchObject({ source_id, duplicate: true });
    await extractOnce();
    expect((await v.detail(source_id)).source.job).toMatchObject({ status: 'retrying', attempt_count: 1, max_attempts: 3 });
    await sql`update pgmq.q_demo_process_test set vt = clock_timestamp() - interval '1 second'`.execute(db); // skip the backoff
    await extractOnce();
    await applyResult();
    expect((await v.detail(source_id)).records).toHaveLength(6);
  });

  it('keeps record approval and calendar approval apart, and detects an outside edit as a conflict', async () => {
    const v = await visitor();
    const src = await v.notice(/Lab viva/);
    const rec = (await v.detail(src.id)).records[0];
    const status = async () => (await v.detail(src.id)).records[0].calendar?.sync_status ?? null;

    expect((await v.call('POST', '/api/calendar/create', { record_ids: [rec.id] })).body.skipped[0].reason).toBe('approve the record first');
    await v.call('POST', '/api/records/decide', { ids: [rec.id], action: 'approve' });
    expect(await status()).toBeNull(); // approving a record alone never touches the calendar
    await v.call('POST', '/api/calendar/create', { record_ids: [rec.id] });
    await syncOnce();
    expect(await status()).toBe('synced');
    expect((await v.call('POST', '/api/calendar/create', { record_ids: [rec.id] })).body.queued).toEqual([]);
    expect((await v.call('GET', '/api/demo/calendar')).body.events.filter((e: any) => /viva/.test(e.summary))).toHaveLength(1);

    expect((await v.call('POST', '/api/demo/calendar/external-edit', { record_id: rec.id })).status).toBe(200);
    await v.call('PATCH', `/api/records/${rec.id}`, { location: 'Room 310' });
    await v.call('POST', '/api/calendar/update', { record_id: rec.id });
    await syncOnce();
    expect(await status()).toBe('conflict');
    await v.call('POST', '/api/calendar/resolve', { record_id: rec.id, resolution: 'overwrite_google' });
    await syncOnce();
    expect(await status()).toBe('synced');
    expect((await v.call('GET', '/api/demo/calendar')).body.events.find((e: any) => /viva/.test(e.summary))).toMatchObject({ location: 'Room 310' });
  });

  it('keeps visitors apart', async () => {
    const [a, b] = [await visitor(), await visitor()];
    const src = await a.notice(/Lab viva/);
    const rec = (await a.detail(src.id)).records[0];
    const [job] = (await a.call('GET', '/api/jobs/failed')).body.jobs;
    expect((await b.call('GET', `/api/sources/${src.id}`)).status).toBe(404);
    expect((await b.call('PATCH', `/api/records/${rec.id}`, { title: 'x' })).status).toBe(404);
    expect((await b.call('POST', `/api/jobs/${job.id}/retry`)).status).toBe(404);
    expect((await b.call('POST', '/api/demo/calendar/external-edit', { record_id: rec.id })).status).toBe(409);
  });

  it('accepts no uploads and exposes no private route', async () => {
    const v = await visitor();
    for (const [method, path] of [['POST', '/api/uploads'], ['POST', '/api/google/connect'], ['POST', '/api/telegram/pair'], ['PUT', '/api/whatsapp/allowlist']] as const) {
      expect((await v.call(method, path)).status, path).toBe(403);
    }
    for (const path of ['/internal/attachments/x', '/webhooks/whatsapp', '/oauth/google/callback']) expect((await fetch(base + path)).status, path).toBe(404);
  });

  it('refuses missing, forged and expired tokens', async () => {
    const v = await visitor();
    const get = (token?: string) => fetch(`${base}/api/sources`, { headers: token ? { Authorization: `Bearer ${token}` } : {} }).then((r) => r.status);
    expect(await get()).toBe(401);
    expect(await get(v.token.replace(v.userId, randomUUID()))).toBe(401);
    expect(await get(`${v.token.slice(0, -2)}xx`)).toBe(401);
    const later = new DemoSessions(db, calendar, { ttlMinutes: 60, maxSessions: 50 });
    expect(later.verify(v.token)).toBeNull(); // a restart makes a new key
    vi.spyOn(sessions as unknown as { now: () => number }, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    expect(await get(v.token)).toBe(401);
    vi.restoreAllMocks();
  });

  it('limits writes, samples and new sessions', async () => {
    const strict = start({ ...LIMITS, writes: 2, newSessions: 2 });
    const v = await visitor(strict.base);
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await v.call('POST', '/api/records/decide', { ids: [randomUUID()], action: 'approve' })).status);
    expect(statuses).toEqual([200, 200, 429]);
    expect((await v.call('GET', '/api/sources')).status).toBe(200); // reading still works
    await visitor(strict.base);
    expect((await fetch(`${strict.base}/api/demo/session`, { method: 'POST' })).status).toBe(429);
    strict.server.close();
  });

  it('stops creating workspaces at the cap', async () => {
    await expect(new DemoSessions(db, calendar, { ttlMinutes: 60, maxSessions: 1 }).create()).rejects.toMatchObject({ status: 503 });
  });

  it('deletes expired workspaces with everything in them and keeps live ones', async () => {
    const [old, live] = [await visitor(), await visitor()];
    await sql`update auth.users set created_at = now() - interval '3 hours' where id = ${old.userId}::uuid`.execute(db);
    expect(await sessions.sweep(65)).toBe(1);
    const left = await db.selectFrom('notice_records').select('user_id').where('user_id', 'in', [old.userId, live.userId]).distinct().execute();
    expect(left.map((r) => r.user_id)).toEqual([live.userId]);
    expect(calendar.list(demoCalendarId(old.userId))).toEqual([]);
    expect(calendar.list(demoCalendarId(live.userId))).toHaveLength(2);
  });

  it('refuses a database that has real users', async () => {
    const id = randomUUID();
    await sql`insert into auth.users (id, email, aud, role) values (${id}::uuid, ${`person-${id}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db);
    await expect(assertDemoDatabase(db)).rejects.toThrow(/real user accounts/);
    await sql`delete from auth.users where id = ${id}::uuid`.execute(db);
  });
});
