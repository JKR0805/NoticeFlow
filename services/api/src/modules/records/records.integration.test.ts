/**
 * Integration tests: real HTTP -> real Express app -> the local Supabase Postgres (see test/testDb.ts).
 * Skipped automatically when the local database is not running. Runs as a synthetic user, never a real one.
 * Every row these tests create carries a unique marker and is deleted afterwards.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { createDb } from '../../db/client.js';
import { TEST_DB_URL, requireDb } from '../../test/testDb.js';
import type { ObjectStore } from '../../storage.js';


const USER = randomUUID(); // synthetic owner, created in beforeAll and deleted afterwards
const DB_URL = TEST_DB_URL;

async function probe(): Promise<boolean> {
  if (!USER || !DB_URL) return false;
  const { db, close } = createDb(DB_URL);
  try {
    await sql`select 1 from notice_records limit 1`.execute(db);
    return true;
  } catch {
    return false;
  } finally {
    await close().catch(() => undefined);
  }
}
const available = requireDb(await probe());

describe.skipIf(!available)('records API (integration)', () => {
  const marker = `TEST-${randomUUID().slice(0, 8)}`;
  const strangerId = randomUUID();
  const { db, close } = createDb(DB_URL);
  const signed: string[] = [];
  const store: ObjectStore = {
    put: async () => undefined,
    remove: async () => undefined,
    signedUrl: async (path) => (signed.push(path), `https://storage.test/${path}`),
  };
  const app = createApp({
    cfg: { WEB_ORIGIN: 'http://localhost:5173', ALLOWED_USER_ID: USER, AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20), MAX_FILE_SIZE_MB: 20 } as never,
    db,
    store,
    verifyJwt: async (t) => {
      if (t === 'good') return USER;
      if (t === 'stranger') return strangerId;
      throw new Error('bad token');
    },
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function api(method: string, path: string, body?: unknown, token: string | null = 'good') {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  }

  let sourceId = '';
  let attachmentId = '';
  const ids: Record<string, string> = {};
  let otherUserId = '';
  let otherRecordId = '';

  async function seedRecord(key: string, fields: Record<string, unknown>) {
    const id = randomUUID();
    ids[key] = id;
    await db
      .insertInto('notice_records')
      .values({
        id, user_id: USER, source_id: sourceId, record_type: 'exam', title: `${marker} ${key}`, timezone: 'Asia/Kolkata',
        applies_to: JSON.stringify({ branch: 'CSE' }), instructions: '[]', warnings: JSON.stringify([{ code: 'missing_field' }]),
        status: 'draft', ...fields,
      })
      .execute();
    await db.insertInto('notice_evidence').values({ record_id: id, user_id: USER, field_name: 'start_at', page: 1, quoted_text: `${key} quote` }).execute();
  }

  beforeAll(async () => {
    await sql`insert into auth.users (id, email, aud, role) values (${USER}::uuid, ${marker + '-owner@test.invalid'}, 'authenticated', 'authenticated')`.execute(db);
    sourceId = randomUUID();
    attachmentId = randomUUID();
    await db.insertInto('source_items').values({ id: sourceId, user_id: USER, source_type: 'upload', subject: marker, status: 'extracted' }).execute();
    await db
      .insertInto('attachments')
      .values({ id: attachmentId, source_id: sourceId, user_id: USER, storage_path: `${USER}/${marker}/x.png`, mime_type: 'image/png', file_size: 1, sha256: marker })
      .execute();
    await seedRecord('a', { start_at: '2026-12-12T04:00:00Z', end_at: '2026-12-12T07:00:00Z' });
    await seedRecord('b', { start_date: '2026-12-14', is_all_day: true });
    await seedRecord('c', { due_date: '2026-12-20', record_type: 'assignment' });
    await seedRecord('d', { start_at: '2026-12-16T04:00:00Z' });
    await seedRecord('e', { start_at: '2026-12-17T04:00:00Z' });

    // A second user (to prove isolation). auth.users needs only an id here; skip those tests if it cannot be created.
    try {
      otherUserId = randomUUID();
      await sql`insert into auth.users (id, email, aud, role) values (${otherUserId}::uuid, ${marker + '@test.invalid'}, 'authenticated', 'authenticated')`.execute(db);
      const otherSource = randomUUID();
      otherRecordId = randomUUID();
      await db.insertInto('source_items').values({ id: otherSource, user_id: otherUserId, source_type: 'upload', subject: marker, status: 'extracted' }).execute();
      await db.insertInto('notice_records').values({ id: otherRecordId, user_id: otherUserId, source_id: otherSource, record_type: 'exam', title: `${marker} other`, timezone: 'Asia/Kolkata', applies_to: '{}', instructions: '[]', warnings: '[]', status: 'draft' }).execute();
    } catch {
      otherUserId = '';
    }
  });

  afterAll(async () => {
    const all = [...Object.values(ids), otherRecordId].filter(Boolean);
    if (all.length) await db.deleteFrom('action_logs').where('target_id', 'in', all).execute();
    await db.deleteFrom('source_items').where('subject', '=', marker).execute(); // cascades records, evidence, approvals, attachments
    if (otherUserId) await sql`delete from auth.users where id = ${otherUserId}::uuid`.execute(db);
    await sql`delete from auth.users where id = ${USER}::uuid`.execute(db);
    server.close();
    await close();
  });

  // ---------------------------------------------------------------- auth

  it('rejects missing, invalid and non-allowed users', async () => {
    expect((await api('GET', '/api/records', undefined, null)).status).toBe(401);
    expect((await api('GET', '/api/records', undefined, 'garbage')).status).toBe(401);
    expect((await api('GET', '/api/records', undefined, 'stranger')).status).toBe(403);
  });

  // ---------------------------------------------------------------- reading

  it('returns the source with attachments, records and evidence; date-only values stay plain strings', async () => {
    const { status, body } = await api('GET', `/api/sources/${sourceId}`);
    expect(status).toBe(200);
    expect(body.attachments).toHaveLength(1);
    expect(body.records).toHaveLength(5);
    const b = body.records.find((r: any) => r.id === ids.b);
    expect(b.start_date).toBe('2026-12-14'); // not "2026-12-13T18:30:00.000Z" (the classic pg Date-at-local-midnight shift)
    expect(b.start_at).toBeNull();
    expect(b.evidence).toHaveLength(1);
    expect(b.evidence[0].quoted_text).toBe('b quote');
  });

  it('lists records filtered by status and source', async () => {
    const { body } = await api('GET', `/api/records?status=draft&source_id=${sourceId}`);
    expect(body.records.map((r: any) => r.id).sort()).toEqual(Object.values(ids).sort());
    expect((await api('GET', '/api/records?status=bogus')).status).toBe(400);
  });

  it('issues a signed URL for the original only for the owner', async () => {
    const ok = await api('GET', `/api/attachments/${attachmentId}/url`);
    expect(ok.status).toBe(200);
    expect(ok.body.url).toContain(marker);
    expect((await api('GET', `/api/attachments/${randomUUID()}/url`)).status).toBe(404);
    expect((await api('GET', '/api/attachments/not-a-uuid/url')).status).toBe(400);
  });

  // ---------------------------------------------------------------- editing

  it('edits a draft, returns a field diff, and writes an audit entry without bumping the version', async () => {
    const { status, body } = await api('PATCH', `/api/records/${ids.a}`, { title: `${marker} a (fixed)`, applies_to: { branch: 'ECE', semester: 5 } });
    expect(status).toBe(200);
    expect(body.changed).toBe(true);
    expect(body.diff.title.old).toBe(`${marker} a`);
    expect(body.record.applies_to).toEqual({ branch: 'ECE', semester: 5 });
    expect(body.record.version).toBe(1); // drafts do not version
    const logs = await db.selectFrom('action_logs').select(['action', 'request']).where('target_id', '=', ids.a).execute();
    expect(logs).toHaveLength(1);
    expect(logs[0]!.action).toBe('edit_record');
    expect((logs[0]!.request as any).diff.title.new).toBe(`${marker} a (fixed)`);
  });

  it('a no-op edit reports changed=false and writes no audit row', async () => {
    const { body } = await api('PATCH', `/api/records/${ids.d}`, { record_type: 'exam' });
    expect(body.changed).toBe(false);
    expect(await db.selectFrom('action_logs').select('id').where('target_id', '=', ids.d).execute()).toHaveLength(0);
  });

  it('setting a timestamp clears the date-only form (and is_all_day must be turned off first)', async () => {
    const bad = await api('PATCH', `/api/records/${ids.b}`, { start_at: '2026-12-14T09:30:00+05:30' });
    expect(bad.status).toBe(400); // b is all-day
    expect(bad.body.error).toMatch(/all-day/);
    const good = await api('PATCH', `/api/records/${ids.b}`, { is_all_day: false, start_at: '2026-12-14T09:30:00+05:30' });
    expect(good.status).toBe(200);
    expect(good.body.record.start_date).toBeNull();
    expect(new Date(good.body.record.start_at).toISOString()).toBe('2026-12-14T04:00:00.000Z');
  });

  it('turning a timed record into a date-only one clears the timestamps', async () => {
    const { status, body } = await api('PATCH', `/api/records/${ids.d}`, { is_all_day: true, start_date: '2026-12-16' });
    expect(status).toBe(200);
    expect(body.record.start_at).toBeNull();
    expect(body.record.start_date).toBe('2026-12-16');
  });

  it('rejects invalid edits with clear messages and changes nothing', async () => {
    const cases: [unknown, RegExp][] = [
      [{ url: 'javascript:alert(1)' }, /http/],
      [{ start_date: '2026-02-31' }, /real calendar date/],
      [{ title: '' }, /title/],
      [{ status: 'approved' }, /unrecognized|status/i],
      [{ start_at: '2026-12-12T12:00:00+05:30', start_date: '2026-12-12' }, /not both/],
      [{ end_at: '2026-12-12T00:00:00Z' }, /end must not be before start/], // a starts 04:00Z
    ];
    for (const [patch, msg] of cases) {
      const r = await api('PATCH', `/api/records/${ids.a}`, patch);
      expect([r.status, r.body.error]).toEqual([400, expect.stringMatching(msg)]);
    }
    const after = await api('GET', `/api/records?source_id=${sourceId}`);
    expect(after.body.records.find((r: any) => r.id === ids.a).status).toBe('draft');
  });

  it('404s for unknown ids and 400s for malformed ones', async () => {
    expect((await api('PATCH', `/api/records/${randomUUID()}`, { title: 'x' })).status).toBe(404);
    expect((await api('PATCH', '/api/records/nope', { title: 'x' })).status).toBe(400);
  });

  // ---------------------------------------------------------------- decisions

  it('approves drafts atomically with an audit row each, and NEVER touches Calendar', async () => {
    const { status, body } = await api('POST', '/api/records/decide', { ids: [ids.a, ids.b], action: 'approve', note: 'looks right' });
    expect(status).toBe(200);
    expect(body.updated.sort()).toEqual([ids.a, ids.b].sort());
    expect(body.skipped).toEqual([]);

    const rows = await db.selectFrom('notice_records').select(['id', 'status']).where('id', 'in', [ids.a, ids.b]).execute();
    expect(rows.every((r) => r.status === 'approved')).toBe(true);
    const audit = await db.selectFrom('approvals').select(['record_id', 'action', 'note']).where('record_id', 'in', [ids.a, ids.b]).execute();
    expect(audit).toHaveLength(2);
    expect(audit.every((a) => a.action === 'approve_record' && a.note === 'looks right')).toBe(true);

    // Invariants 1 and 2: record approval is separate from Calendar approval.
    expect(await db.selectFrom('calendar_links').select('id').where('record_id', 'in', [ids.a, ids.b]).execute()).toHaveLength(0);
    expect(await db.selectFrom('approvals').select('id').where('record_id', 'in', [ids.a, ids.b]).where('action', 'like', 'approve_calendar%').execute()).toHaveLength(0);
    expect(await db.selectFrom('action_logs').select('id').where('target_id', 'in', [ids.a, ids.b]).where('action', 'like', '%calendar%').execute()).toHaveLength(0);
  });

  it('a stale or repeated decision is skipped, not applied twice', async () => {
    const again = await api('POST', '/api/records/decide', { ids: [ids.a], action: 'approve' });
    expect(again.body.updated).toEqual([]);
    expect(again.body.skipped).toEqual([{ id: ids.a, reason: 'already approved' }]);
    const reject = await api('POST', '/api/records/decide', { ids: [ids.a], action: 'reject' });
    expect(reject.body.skipped[0].reason).toBe('already approved'); // an approved record cannot be silently rejected
    expect(await db.selectFrom('approvals').select('id').where('record_id', '=', ids.a).execute()).toHaveLength(1);
  });

  it('mixes outcomes in one bulk call and reports each', async () => {
    const ghost = randomUUID();
    const { body } = await api('POST', '/api/records/decide', { ids: [ids.c, ids.a, ghost, ids.c], action: 'reject' });
    expect(body.updated).toEqual([ids.c]); // duplicates in the request are collapsed
    expect(body.skipped).toEqual(expect.arrayContaining([{ id: ids.a, reason: 'already approved' }, { id: ghost, reason: 'not found' }]));
  });

  it('validates the decide request', async () => {
    expect((await api('POST', '/api/records/decide', { ids: [], action: 'approve' })).status).toBe(400);
    expect((await api('POST', '/api/records/decide', { ids: ['x'], action: 'approve' })).status).toBe(400);
    expect((await api('POST', '/api/records/decide', { ids: [ids.e], action: 'delete' })).status).toBe(400);
    expect((await api('POST', '/api/records/decide', { ids: Array(201).fill(randomUUID()), action: 'approve' })).status).toBe(400);
  });

  it('editing an APPROVED record bumps its version; rejected records cannot be edited', async () => {
    const edit = await api('PATCH', `/api/records/${ids.a}`, { location: 'Hall 3' });
    expect(edit.status).toBe(200);
    expect(edit.body.record.version).toBe(2);
    expect(edit.body.record.status).toBe('approved');
    const rejectedEdit = await api('PATCH', `/api/records/${ids.c}`, { title: 'nope' });
    expect(rejectedEdit.status).toBe(409);
  });

  it('shows every decision and edit in the history, sorted newest first by its stored timestamp', async () => {
    const { status, body } = await api('GET', `/api/records/${ids.a}/history`);
    expect(status).toBe(200);
    const kinds = body.history.map((h: any) => `${h.kind}:${h.action}`);
    // The contract: all three entries are there, and the list is in descending timestamp order. It deliberately
    // does NOT assert the logical order of separate requests: the local Docker database clock drifts fast and
    // then jumps back by up to ~1s, so timestamps of back-to-back requests are not reliable on this machine.
    expect([...kinds].sort()).toEqual(['decision:approve_record', 'edit:edit_record', 'edit:edit_record']);
    const ats: string[] = body.history.map((h: any) => h.at);
    expect(ats).toEqual([...ats].sort().reverse());
    expect((await api('GET', `/api/records/${randomUUID()}/history`)).status).toBe(404);
  });

  it('orders history deterministically, including entries inside the same millisecond', async () => {
    // Explicit timestamps, so the result does not depend on the database clock at all.
    const id = ids.e;
    const at = (s: string) => new Date(s);
    await db.insertInto('approvals').values({ id: randomUUID(), user_id: USER, record_id: id, action: 'approve_record', decided_at: at('2030-01-01T10:00:00.000Z') }).execute();
    await sql`insert into action_logs (id, user_id, action, target_type, target_id, status, request, created_at)
              values (${randomUUID()}::uuid, ${USER}::uuid, 'edit_record', 'notice_record', ${id}::uuid, 'ok', '{"diff":{"title":{"old":"a","new":"b"}}}'::jsonb, '2030-01-01 10:00:00.000300+00'),
                     (${randomUUID()}::uuid, ${USER}::uuid, 'edit_record', 'notice_record', ${id}::uuid, 'ok', '{"diff":{"title":{"old":"b","new":"c"}}}'::jsonb, '2030-01-01 10:00:00.000900+00'),
                     (${randomUUID()}::uuid, ${USER}::uuid, 'edit_record', 'notice_record', ${id}::uuid, 'ok', '{"diff":{"title":{"old":"c","new":"d"}}}'::jsonb, '2029-12-31 23:00:00+00')`.execute(db);
    const { body } = await api('GET', `/api/records/${id}/history`);
    // newest first: .000900, .000300 (both inside the same millisecond as the decision's .000000 + under 1 ms apart), the decision, then the older edit
    expect(body.history.map((h: any) => [h.kind, h.at])).toEqual([
      ['edit', '2030-01-01T10:00:00.000900Z'],
      ['edit', '2030-01-01T10:00:00.000300Z'],
      ['decision', '2030-01-01T10:00:00.000000Z'],
      ['edit', '2029-12-31T23:00:00.000000Z'],
    ]);
  });

  // ---------------------------------------------------------------- isolation

  it("cannot read, edit, decide or fetch another user's data", async (ctx) => {
    if (!otherUserId) return ctx.skip();
    const list = await api('GET', `/api/records?limit=500`);
    expect(list.body.records.some((r: any) => r.id === otherRecordId)).toBe(false);
    expect((await api('PATCH', `/api/records/${otherRecordId}`, { title: 'hijack' })).status).toBe(404);
    expect((await api('GET', `/api/records/${otherRecordId}/history`)).status).toBe(404);
    const decide = await api('POST', '/api/records/decide', { ids: [otherRecordId], action: 'approve' });
    expect(decide.body.skipped).toEqual([{ id: otherRecordId, reason: 'not found' }]);
    const untouched = await db.selectFrom('notice_records').select(['title', 'status']).where('id', '=', otherRecordId).executeTakeFirstOrThrow();
    expect(untouched).toEqual({ title: `${marker} other`, status: 'draft' });
  });
});
