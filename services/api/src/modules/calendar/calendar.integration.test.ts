/**
 * Calendar sync, end to end: real service + real worker logic + real Postgres/PGMQ, against a FAKE Google.
 * Uses synthetic users (never the dev user) and a dedicated test queue, and cleans up after itself.
 * Skipped automatically when the local database is not available.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pino from 'pino';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptToken } from '../../crypto/tokens.js';
import { createDb } from '../../db/client.js';
import { TEST_DB_URL, requireDb } from '../../test/testDb.js';
import { handleCalendarMessage, type CalendarDeps } from '../../queue/calendar.js';
import { readVisible } from '../../test/queueHelpers.js';
import { FakeGoogle } from '../../test/fakeGoogle.js';
import { editRecord, HttpError } from '../records/service.js';
import { createCalendarClientFactory, tokenAad } from './client.js';
import { eventIdForRecord } from './eventMapping.js';
import { CalendarApi, GOOGLE_ENDPOINTS, GoogleOAuth } from './google.js';
import { requestCalendarCreate, requestCalendarUpdate, resolveCalendarConflict } from './service.js';


const DB_URL = TEST_DB_URL;
async function probe(): Promise<boolean> {
  if (!DB_URL) return false;
  const { db, close } = createDb(DB_URL);
  try {
    await sql`select 1 from calendar_links limit 1`.execute(db);
    await sql`select 1 from auth.users limit 1`.execute(db);
    return true;
  } catch {
    return false;
  } finally {
    await close().catch(() => undefined);
  }
}
const available = requireDb(await probe());

const QUEUE = 'calendar_actions_test' as const;
const CAL = 'cal-1';

describe.skipIf(!available)('Calendar sync (integration, fake Google)', () => {
  const marker = `CALTEST-${randomUUID().slice(0, 8)}`;
  const { db, close } = createDb(DB_URL);
  const keys = { 1: randomBytes(32) };
  const users: string[] = [];
  let uid = '';
  let fake: FakeGoogle;
  let deps: CalendarDeps;

  const oauth = () => new GoogleOAuth({ clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost/cb', scope: 'scope' }, fake.fetch, GOOGLE_ENDPOINTS);
  const makeDeps = (): CalendarDeps => ({
    db, log: pino({ level: 'silent' }), queue: QUEUE,
    getCalendar: createCalendarClientFactory(db, oauth(), keys, (t) => new CalendarApi(t, fake.fetch)),
  });

  async function newUser(connected: boolean): Promise<string> {
    const id = randomUUID();
    users.push(id);
    await sql`insert into auth.users (id, email, aud, role) values (${id}::uuid, ${`${marker}-${id.slice(0, 4)}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db);
    await db.insertInto('source_items').values({ id: randomUUID(), user_id: id, source_type: 'upload', subject: marker, status: 'extracted' }).execute();
    if (connected) {
      await db.insertInto('oauth_tokens').values({ user_id: id, provider: 'google', refresh_token_enc: encryptToken('rt-secret-1', keys[1], tokenAad(id), 1), key_version: 1, scopes: ['scope'] }).execute();
      await db.insertInto('integrations').values({ user_id: id, kind: 'google_calendar', enabled: true, config: JSON.stringify({ calendar_id: CAL }) }).execute();
    }
    return id;
  }

  async function seed(owner: string, fields: Record<string, unknown> = {}): Promise<string> {
    const src = await db.selectFrom('source_items').select('id').where('user_id', '=', owner).executeTakeFirstOrThrow();
    const id = randomUUID();
    await db.insertInto('notice_records').values({
      id, user_id: owner, source_id: src.id, record_type: 'exam', title: `${marker} Operating Systems`, timezone: 'Asia/Kolkata',
      applies_to: '{}', instructions: JSON.stringify(['Bring ID']), warnings: '[]', status: 'approved',
      start_at: '2026-12-14T04:00:00Z', end_at: '2026-12-14T07:00:00Z', ...fields,
    }).execute();
    return id;
  }

  /** Run whatever is queued, like the consumer would. Returns the errors that made jobs retry. */
  async function pump(d: CalendarDeps = deps, rounds = 1): Promise<string[]> {
    const errors: string[] = [];
    for (let i = 0; i < rounds; i++) {
      for (const msg of await readVisible(db, QUEUE, 20)) {
        try { await handleCalendarMessage(d, msg); } catch (e) { errors.push((e as Error).message); }
      }
    }
    return errors;
  }
  const link = (recordId: string) => db.selectFrom('calendar_links').selectAll().where('record_id', '=', recordId).executeTakeFirst();
  const queued = async () => (await sql<{ n: string }>`select count(*)::text as n from pgmq.q_calendar_actions_test`.execute(db)).rows[0]!.n;
  const gEvent = (recordId: string) => fake.events.get(`${CAL}/${eventIdForRecord(recordId)}`);
  const approvals = (recordId: string) => db.selectFrom('approvals').select(['action', 'note']).where('record_id', '=', recordId).execute();

  beforeAll(async () => {
    await sql`select pgmq.create('calendar_actions_test')`.execute(db);
    uid = await newUser(true);
  });
  beforeEach(async () => {
    fake = new FakeGoogle();
    deps = makeDeps();
    await sql`select pgmq.purge_queue('calendar_actions_test')`.execute(db);
    await db.deleteFrom('calendar_links').where('user_id', '=', uid).execute();
    await db.deleteFrom('notice_records').where('user_id', '=', uid).execute();
  });
  afterAll(async () => {
    for (const u of users) await sql`delete from auth.users where id = ${u}::uuid`.execute(db); // cascades everything it owns
    await sql`select pgmq.drop_queue('calendar_actions_test')`.execute(db).catch(() => undefined);
    await close();
  });

  // ------------------------------------------------------------------ approval gate

  it('queues a Calendar job ONLY through an explicit approval, recorded atomically', async () => {
    const id = await seed(uid);
    expect(await approvals(id)).toEqual([]);
    expect(await queued()).toBe('0'); // approving a record did not queue anything

    const res = await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    expect(res).toEqual({ queued: [id], skipped: [] });
    expect((await approvals(id)).map((a) => a.action)).toEqual(['approve_calendar_create']);
    expect((await link(id))!.sync_status).toBe('pending');
    expect(await queued()).toBe('1');
    expect(fake.requests).toHaveLength(0); // requesting does not talk to Google
  });

  it('refuses records that are not approved, have no date, or do not exist: nothing queued, nothing recorded', async () => {
    const draft = await seed(uid, { status: 'draft' });
    const undated = await seed(uid, { start_at: null, end_at: null });
    const res = await requestCalendarCreate(db, uid, [draft, undated, randomUUID()], { queue: QUEUE });
    expect(res.queued).toEqual([]);
    expect(res.skipped.map((s) => s.reason).sort()).toEqual(['approve the record first', 'no date', 'not found']);
    expect(await queued()).toBe('0');
    expect(await approvals(draft)).toEqual([]);
    expect(await link(draft)).toBeUndefined();
  });

  it('requires a connected Google account', async () => {
    const other = await newUser(false);
    const id = await seed(other);
    await expect(requestCalendarCreate(db, other, [id], { queue: QUEUE })).rejects.toMatchObject({ status: 409, message: /Connect Google/ });
    expect(await queued()).toBe('0');
  });

  it("cannot queue another user's record", async () => {
    const other = await newUser(true);
    const theirs = await seed(other);
    const res = await requestCalendarCreate(db, uid, [theirs], { queue: QUEUE });
    expect(res.skipped).toEqual([{ id: theirs, reason: 'not found' }]);
    expect(await link(theirs)).toBeUndefined();
  });

  // ------------------------------------------------------------------ create

  it('creates exactly one event with the deterministic id, our marker, and the right body', async () => {
    const id = await seed(uid, { start_at: null, end_at: null, start_date: '2026-12-14', is_all_day: true });
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    expect(await pump()).toEqual([]);

    const events = fake.eventsOn(CAL);
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e.id).toBe(eventIdForRecord(id));
    expect(e.start).toEqual({ date: '2026-12-14' });
    expect(e.end).toEqual({ date: '2026-12-15' }); // exclusive end
    expect((e as any).extendedProperties.private).toEqual({ noticeflowRecordId: id, noticeflowVersion: '1' });
    const l = (await link(id))!;
    expect(l).toMatchObject({ sync_status: 'synced', google_event_id: e.id, etag: e.etag, last_synced_version: 1, last_error: null });
    expect(await queued()).toBe('0');
  });

  it('a duplicate request does not create a second event or a second queue message', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    expect((await requestCalendarCreate(db, uid, [id], { queue: QUEUE })).skipped[0]!.reason).toBe('already queued');
    await pump();
    expect((await requestCalendarCreate(db, uid, [id, id], { queue: QUEUE })).skipped[0]!.reason).toBe('already on the calendar');
    expect(await queued()).toBe('0');
    expect(fake.eventsOn(CAL)).toHaveLength(1);
    expect((await approvals(id)).filter((a) => a.action === 'approve_calendar_create')).toHaveLength(1);
  });

  // ------------------------------------------------------------------ idempotency (acceptance: zero duplicates on retry)

  it('LOST REPLY: Google applied the insert but we never saw the answer; the retry adopts it, no duplicate', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    fake.failNext('POST', /\/events$/, 'lost-reply');

    const first = await pump();
    expect(first).toHaveLength(1); // looked like a failure to us...
    expect(fake.eventsOn(CAL)).toHaveLength(1); // ...but Google DID create it
    expect((await link(id))!.sync_status).toBe('pending');

    expect(await pump()).toEqual([]); // the retry: 409 -> read it back -> adopt
    expect(fake.eventsOn(CAL)).toHaveLength(1); // still exactly one
    expect(await link(id)).toMatchObject({ sync_status: 'synced', etag: gEvent(id)!.etag });
  });

  it('the same job delivered twice (redelivery after success) still leaves exactly one event', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    const [msg] = await readVisible(db, QUEUE, 1);
    await handleCalendarMessage(deps, msg!);
    await sql`select pgmq.send('calendar_actions_test', ${JSON.stringify(msg!.message)}::jsonb)`.execute(db); // the duplicate delivery
    await pump();
    expect(fake.eventsOn(CAL)).toHaveLength(1);
    expect((await link(id))!.sync_status).toBe('synced');
  });

  it('a retried create after the record was edited records how stale the Google copy is', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    fake.failNext('POST', /\/events$/, 'lost-reply');
    await pump(); // Google has v1
    await editRecord(db, uid, id, { location: 'Hall 3' }); // record is now v2
    await pump(); // retry adopts the v1 event
    expect((await link(id))!.last_synced_version).toBe(1); // honest: Google still shows v1
    expect((await requestCalendarUpdate(db, uid, id, { queue: QUEUE })).queued).toEqual([id]); // so an update is offered
  });

  it('transient Google errors retry; after the attempt limit the link fails with a readable reason', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    fake.failNext('POST', /\/events$/, 'http500', 100);
    const errors = await pump(deps, 7);
    expect(errors.length).toBeGreaterThanOrEqual(5);
    expect(await link(id)).toMatchObject({ sync_status: 'failed' });
    expect((await link(id))!.last_error).toMatch(/could not be reached/);
    expect(await queued()).toBe('0'); // archived, not retried forever
    expect(fake.eventsOn(CAL)).toHaveLength(0);
  });

  it('a failed link can be retried by approving again, reusing the same event id', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    fake.failNext('POST', /\/events$/, 'http500', 100);
    await pump(deps, 7);
    expect((await link(id))!.sync_status).toBe('failed');
    fake = new FakeGoogle(); deps = makeDeps(); // Google recovered
    expect((await requestCalendarCreate(db, uid, [id], { queue: QUEUE })).queued).toEqual([id]);
    await pump();
    expect((await link(id))!.sync_status).toBe('synced');
    expect(gEvent(id)).toBeDefined();
    expect(await db.selectFrom('calendar_links').select('id').where('record_id', '=', id).execute()).toHaveLength(1);
  });

  // ------------------------------------------------------------------ failure classification

  it('revoked Google access fails at once with a reconnect message and is not retried', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    fake.refreshTokenValid = false;
    expect(await pump()).toEqual([]); // permanent: no retry loop
    expect(await link(id)).toMatchObject({ sync_status: 'failed' });
    expect((await link(id))!.last_error).toMatch(/Reconnect Google Calendar/);
    expect(await queued()).toBe('0');
    expect(fake.requests.filter((r) => r.path.startsWith('/calendar'))).toHaveLength(0);
  });

  it('unreadable stored credentials (copied from another user) are a permanent failure, never used', async () => {
    const victim = await newUser(false);
    const row = await db.selectFrom('oauth_tokens').select('refresh_token_enc').where('user_id', '=', uid).executeTakeFirstOrThrow();
    await db.insertInto('oauth_tokens').values({ user_id: victim, provider: 'google', refresh_token_enc: row.refresh_token_enc, key_version: 1, scopes: [] }).execute();
    await db.insertInto('integrations').values({ user_id: victim, kind: 'google_calendar', enabled: true, config: JSON.stringify({ calendar_id: CAL }) }).execute();
    const id = await seed(victim);
    await requestCalendarCreate(db, victim, [id], { queue: QUEUE });
    await pump();
    expect((await link(id))!.last_error).toMatch(/Reconnect/);
    expect(fake.tokenCalls).toBe(0); // we never even tried to use it
  });

  it('refuses to sync a record that is no longer approved after it was queued', async () => {
    const id = await seed(uid);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    await db.updateTable('notice_records').set({ status: 'rejected' }).where('id', '=', id).execute();
    await pump();
    expect((await link(id))!.last_error).toMatch(/no longer approved/);
    expect(fake.eventsOn(CAL)).toHaveLength(0);
  });

  it('never adopts an unrelated event that happens to use the same id', async () => {
    const id = await seed(uid);
    fake.events.set(`${CAL}/${eventIdForRecord(id)}`, { id: eventIdForRecord(id), etag: '"x"', status: 'confirmed', extendedProperties: { private: { noticeflowRecordId: randomUUID() } } });
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    await pump();
    expect(await link(id)).toMatchObject({ sync_status: 'failed' });
    expect((await link(id))!.last_error).toMatch(/unrelated event/);
  });

  // ------------------------------------------------------------------ update / conflicts

  async function synced(fields: Record<string, unknown> = {}) {
    const id = await seed(uid, fields);
    await requestCalendarCreate(db, uid, [id], { queue: QUEUE });
    await pump();
    expect((await link(id))!.sync_status).toBe('synced');
    return id;
  }

  it('an approved edit updates the SAME event after a separate approval; no duplicate', async () => {
    const id = await synced();
    expect((await requestCalendarUpdate(db, uid, id, { queue: QUEUE })).skipped[0]!.reason).toMatch(/up to date/);
    await editRecord(db, uid, id, { title: `${marker} OS (moved)`, location: 'Hall 3' });
    expect((await link(id))!.last_synced_version).toBe(1); // editing alone does not touch Google
    expect(await queued()).toBe('0');

    expect((await requestCalendarUpdate(db, uid, id, { queue: QUEUE })).queued).toEqual([id]);
    await pump();
    expect(fake.eventsOn(CAL)).toHaveLength(1);
    expect(gEvent(id)).toMatchObject({ summary: `${marker} OS (moved)`, location: 'Hall 3' });
    expect(await link(id)).toMatchObject({ sync_status: 'synced', last_synced_version: 2, etag: gEvent(id)!.etag });
    expect((await approvals(id)).map((a) => a.action)).toEqual(expect.arrayContaining(['approve_calendar_create', 'approve_calendar_update']));
  });

  it('CONFLICT: an event edited in Google is NOT overwritten; the user must choose', async () => {
    const id = await synced();
    fake.userEdits(CAL, eventIdForRecord(id), { summary: 'My own title in Google' });
    await editRecord(db, uid, id, { location: 'Hall 3' });
    await requestCalendarUpdate(db, uid, id, { queue: QUEUE });
    await pump();

    expect(gEvent(id)!.summary).toBe('My own title in Google'); // untouched
    expect(await link(id)).toMatchObject({ sync_status: 'conflict' });
    expect((await link(id))!.last_error).toMatch(/changed in Google Calendar/);
    // no further updates while the conflict stands
    expect((await requestCalendarUpdate(db, uid, id, { queue: QUEUE })).skipped[0]!.reason).toMatch(/conflict/);
  });

  it('conflict -> "overwrite Google": a fresh, explicit approval pushes our version', async () => {
    const id = await synced();
    fake.userEdits(CAL, eventIdForRecord(id), { summary: 'My own title in Google' });
    await editRecord(db, uid, id, { title: `${marker} ours` });
    await requestCalendarUpdate(db, uid, id, { queue: QUEUE });
    await pump();
    await resolveCalendarConflict(db, uid, id, 'overwrite_google', { queue: QUEUE });
    await pump();
    expect(gEvent(id)!.summary).toBe(`${marker} ours`);
    expect((await link(id))!.sync_status).toBe('synced');
    expect((await approvals(id)).some((a) => a.note?.includes('overwrite'))).toBe(true);
  });

  it('conflict -> "keep Google": nothing is written to Google, and later updates work with the fresh etag', async () => {
    const id = await synced();
    fake.userEdits(CAL, eventIdForRecord(id), { summary: 'My own title in Google' });
    await editRecord(db, uid, id, { location: 'Hall 3' });
    await requestCalendarUpdate(db, uid, id, { queue: QUEUE });
    await pump();
    const before = fake.requests.filter((r) => r.method === 'PATCH').length;
    await resolveCalendarConflict(db, uid, id, 'keep_google', { queue: QUEUE });
    await pump();
    expect(fake.requests.filter((r) => r.method === 'PATCH').length).toBe(before); // no write
    expect(gEvent(id)!.summary).toBe('My own title in Google');
    expect(await link(id)).toMatchObject({ sync_status: 'synced', etag: gEvent(id)!.etag });

    await editRecord(db, uid, id, { location: 'Hall 4' }); // a later edit syncs normally (no stale-etag conflict)
    await requestCalendarUpdate(db, uid, id, { queue: QUEUE });
    await pump();
    expect((await link(id))!.sync_status).toBe('synced');
    expect(gEvent(id)!.location).toBe('Hall 4');
  });

  it('an event deleted in Google is reported as a conflict, not silently recreated', async () => {
    const id = await synced();
    fake.userDeletes(CAL, eventIdForRecord(id));
    await editRecord(db, uid, id, { location: 'Hall 3' });
    await requestCalendarUpdate(db, uid, id, { queue: QUEUE });
    await pump();
    expect(await link(id)).toMatchObject({ sync_status: 'conflict' });
    expect((await link(id))!.last_error).toMatch(/deleted in Google/);
    expect(fake.eventsOn(CAL)).toHaveLength(0);
  });

  it('only resolves a real conflict', async () => {
    const id = await synced();
    await expect(resolveCalendarConflict(db, uid, id, 'keep_google', { queue: QUEUE })).rejects.toBeInstanceOf(HttpError);
    await expect(resolveCalendarConflict(db, uid, randomUUID(), 'keep_google', { queue: QUEUE })).rejects.toMatchObject({ status: 404 });
  });

  // ------------------------------------------------------------------ secrets and caching

  it('no token ever reaches the database in the clear, the audit trail, or an error message', async () => {
    const id = await synced();
    fake.refreshTokenValid = true;
    const rows = await sql<{ blob: string }>`
      select coalesce(string_agg(response::text, ' '), '') || ' ' || coalesce((select string_agg(coalesce(last_error,''), ' ') from calendar_links where user_id = ${uid}::uuid), '') ||
             ' ' || encode((select refresh_token_enc from oauth_tokens where user_id = ${uid}::uuid), 'escape') as blob
      from action_logs where user_id = ${uid}::uuid`.execute(db);
    const all = rows.rows[0]!.blob;
    expect(all).not.toContain('rt-secret');
    expect(all).not.toMatch(/\bat-\d+\b/);
    expect(id).toBeTruthy();
  });

  it('reuses the short-lived access token instead of refreshing on every job', async () => {
    const a = await seed(uid);
    const b = await seed(uid);
    await requestCalendarCreate(db, uid, [a, b], { queue: QUEUE });
    await pump();
    expect(fake.eventsOn(CAL)).toHaveLength(2);
    expect(fake.tokenCalls).toBe(1);
  });

  it('writes an audit entry for every Calendar outcome', async () => {
    const id = await synced();
    const logs = await db.selectFrom('action_logs').select(['action', 'status']).where('target_id', '=', id).execute();
    expect(logs).toEqual([{ action: 'calendar_create', status: 'ok' }]);
  });
});
