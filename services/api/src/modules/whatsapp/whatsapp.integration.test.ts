/**
 * WhatsApp ingestion end to end: real HTTP -> real app -> real Postgres/PGMQ, against a FAKE Meta.
 * Synthetic user, dedicated *_test queues (so no running worker/consumer can interfere), self-cleaning.
 * Skipped automatically when the local database is not available.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { createDb } from '../../db/client.js';
import { TEST_DB_URL, requireDb } from '../../test/testDb.js';
import { handleIngestMessage, type IngestDeps } from '../../queue/ingest.js';
import { readVisible } from '../../test/queueHelpers.js';
import { FakeGraph, fakePng } from '../../test/fakeGraph.js';
import type { ObjectStore } from '../../storage.js';
import { GraphClient } from './graph.js';
import { signBody } from './signature.js';


const DB_URL = TEST_DB_URL;
async function probe() {
  if (!DB_URL) return false;
  const { db, close } = createDb(DB_URL);
  try { await sql`select 1 from inbound_events limit 1`.execute(db); return true; } catch { return false; } finally { await close().catch(() => undefined); }
}
const available = requireDb(await probe());

const SECRET = 'meta-app-secret';
const VERIFY = 'my-verify-token';
const ME = '919876543210';
const STRANGER = '919000000000';
const queues = { ingest: 'ingest_test', processSource: 'process_source_test' } as const;

describe.skipIf(!available)('WhatsApp ingestion (integration, fake Meta)', () => {
  const { db, close } = createDb(DB_URL);
  const uid = randomUUID();
  const marker = `WATEST-${uid.slice(0, 6)}`;
  const objects = new Map<string, Buffer>();
  const store: ObjectStore = {
    put: async (p, b) => void objects.set(p, b),
    remove: async (ps) => void ps.forEach((p) => objects.delete(p)),
    signedUrl: async (p) => `https://storage.test/${p}`,
  };
  let graph: FakeGraph;
  let deps: IngestDeps;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let disabled: typeof server;
  let base = '';
  let baseOff = '';

  const cfg = (enabled: boolean) => ({
    WEB_ORIGIN: 'http://x', ALLOWED_USER_ID: uid, AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20), MAX_FILE_SIZE_MB: 20,
    WHATSAPP_WEBHOOK_ENABLED: enabled, WHATSAPP_VERIFY_TOKEN: VERIFY, WHATSAPP_APP_SECRET: SECRET,
  }) as never;
  const build = (enabled: boolean) => createApp({
    cfg: cfg(enabled), db, store, whatsappQueues: queues,
    verifyJwt: async (t) => { if (t === 'good') return uid; throw new Error('bad'); },
  });

  const makeDeps = (maxBytes = 20 * 1024 * 1024): IngestDeps => ({
    db, log: pino({ level: 'silent' }), store, maxBytes, queues,
    graph: new GraphClient(graph.token, 'v21.0', graph.fetch),
  });

  const payload = (messages: unknown[]) => ({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', messages } }] }] });
  const text = (id: string, from = ME, body = 'Exam tomorrow at 10 AM', ts = Math.floor(Date.now() / 1000)) => ({ from, id, timestamp: String(ts), type: 'text', text: { body } });
  const image = (id: string, mediaId: string, from = ME, extra: Record<string, unknown> = {}) => ({ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'image', image: { id: mediaId, mime_type: 'image/png', ...extra } });

  async function post(body: unknown | string, opts: { secret?: string; header?: string | null } = {}, root = base) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const sig = opts.header === undefined ? signBody(raw, opts.secret ?? SECRET) : opts.header;
    if (sig !== null) headers['X-Hub-Signature-256'] = sig;
    const res = await fetch(`${root}/webhooks/whatsapp`, { method: 'POST', headers, body: raw });
    return res.status;
  }
  async function api(method: string, path: string, body?: unknown, token: string | null = 'good') {
    const res = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  }

  const sources = () => db.selectFrom('source_items').selectAll().where('user_id', '=', uid).orderBy('created_at').execute();
  const queued = async (q: string) => (await sql<{ n: string }>`select count(*)::text as n from ${sql.table(`pgmq.q_${q}`)}`.execute(db)).rows[0]!.n;
  const pump = async (d: IngestDeps = deps, rounds = 1) => {
    const errors: string[] = [];
    for (let i = 0; i < rounds; i++) {
      for (const msg of await readVisible(db, queues.ingest, 20)) {
        try { await handleIngestMessage(d, msg); } catch (e) { errors.push((e as Error).message); }
      }
    }
    return errors;
  };

  beforeAll(async () => {
    await sql`insert into auth.users (id, email, aud, role) values (${uid}::uuid, ${`${marker}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db);
    await sql`select pgmq.create('ingest_test')`.execute(db);
    await sql`select pgmq.create('process_source_test')`.execute(db);
    server = build(true).listen(0);
    disabled = build(false).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    baseOff = `http://127.0.0.1:${(disabled.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    graph = new FakeGraph();
    deps = makeDeps();
    objects.clear();
    await sql`select pgmq.purge_queue('ingest_test')`.execute(db);
    await sql`select pgmq.purge_queue('process_source_test')`.execute(db);
    await db.deleteFrom('source_items').where('user_id', '=', uid).execute(); // cascades attachments, jobs
    await db.deleteFrom('inbound_events').where('user_id', '=', uid).execute();
    await db.deleteFrom('integrations').where('user_id', '=', uid).execute();
    await api('PUT', '/api/whatsapp/allowlist', { numbers: [ME] });
  });
  afterAll(async () => {
    server.close(); disabled.close();
    await sql`delete from auth.users where id = ${uid}::uuid`.execute(db);
    await sql`select pgmq.drop_queue('ingest_test')`.execute(db).catch(() => undefined);
    await sql`select pgmq.drop_queue('process_source_test')`.execute(db).catch(() => undefined);
    await close();
  });

  // ------------------------------------------------------------------ handshake and authentication

  it('answers the subscription handshake only for the right mode and verify token', async () => {
    const get = (q: Record<string, string>) => fetch(`${base}/webhooks/whatsapp?${new URLSearchParams(q)}`);
    const ok = await get({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': 'abc123' });
    expect([ok.status, await ok.text()]).toEqual([200, 'abc123']);
    expect((await get({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'x' })).status).toBe(403);
    expect((await get({ 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY, 'hub.challenge': 'x' })).status).toBe(403);
    expect((await get({ 'hub.challenge': 'x' })).status).toBe(403);
    expect((await get({})).status).toBe(403);
  });

  it('rejects missing, wrong and forged signatures with 401 BEFORE parsing, and stores nothing', async () => {
    const body = payload([text('wamid.sig')]);
    expect(await post(body, { header: null })).toBe(401);
    expect(await post(body, { secret: 'attacker-guess' })).toBe(401);
    expect(await post(body, { header: 'sha256=' + '0'.repeat(64) })).toBe(401);
    expect(await post('this is not json', { secret: 'attacker-guess' })).toBe(401); // 401, not 400: signature is checked first
    expect(await sources()).toHaveLength(0);
    expect(await db.selectFrom('inbound_events').select('id').where('user_id', '=', uid).execute()).toHaveLength(0);
    expect(await queued(queues.processSource)).toBe('0');
  });

  it('verifies the signature over the RAW bytes: same JSON, different bytes, is rejected', async () => {
    const compact = JSON.stringify(payload([text('wamid.raw')]));
    const spaced = JSON.stringify(payload([text('wamid.raw')]), null, 2); // parses identically, different bytes
    expect(await post(spaced, { header: signBody(compact, SECRET) })).toBe(401);
    expect(await post(spaced)).toBe(200); // signed over exactly what was sent
  });

  it('is not mounted at all when the webhook is disabled', async () => {
    expect(await post(payload([text('wamid.off')]), {}, baseOff)).toBe(404);
  });

  it('rejects an oversized body without storing anything', async () => {
    expect(await post('x'.repeat(2 * 1024 * 1024))).toBe(413);
    expect(await sources()).toHaveLength(0);
  });

  it('tolerates garbage that IS correctly signed (answers 200, creates nothing)', async () => {
    for (const body of ['{}', '[]', '"x"', 'null', JSON.stringify({ object: 'whatsapp_business_account', entry: 'x' }), JSON.stringify(payload([{ id: 'a' }, null, 5]))]) {
      expect([body, await post(body)]).toEqual([body, 200]);
    }
    expect(await post('not json at all')).toBe(400);
    expect(await sources()).toHaveLength(0);
  });

  // ------------------------------------------------------------------ text messages

  it('stores an allowed text message, queues processing atomically, and keeps only a minimal receipt', async () => {
    const ts = Math.floor(Date.now() / 1000) - 120;
    expect(await post(payload([text('wamid.t1', ME, 'Viva tomorrow at 10 AM, Room 204', ts)]))).toBe(200);
    const [s] = await sources();
    expect(s).toMatchObject({ source_type: 'whatsapp', external_message_id: 'wamid.t1', sender: ME, body_text: 'Viva tomorrow at 10 AM, Room 204', status: 'queued' });
    expect(Math.abs(new Date(s!.received_at as string).getTime() - ts * 1000)).toBeLessThan(1000); // Meta's timestamp is the date anchor
    const job = await db.selectFrom('processing_jobs').select(['job_type', 'status', 'queue_msg_id']).where('source_id', '=', s!.id as string).executeTakeFirstOrThrow();
    expect(job).toMatchObject({ job_type: 'PROCESS_SOURCE', status: 'queued' });
    expect(job.queue_msg_id).not.toBeNull();
    const [m] = await readVisible(db, queues.processSource, 5);
    expect(m!.message).toMatchObject({ source_id: s!.id, user_id: uid, job_type: 'PROCESS_SOURCE', schema_version: '1.1' });

    const receipt = await db.selectFrom('inbound_events').select(['payload', 'source_id']).where('external_id', '=', 'wamid.t1').executeTakeFirstOrThrow();
    expect(receipt.source_id).toBe(s!.id);
    expect(JSON.stringify(receipt.payload)).not.toContain('Viva'); // no message body in the receipt
  });

  it('ignores a message timestamp that is absurdly old or in the future (uses "now")', async () => {
    await post(payload([text('wamid.old', ME, 'a', 1000), text('wamid.fut', ME, 'b', Math.floor(Date.now() / 1000) + 86400 * 400)]));
    for (const s of await sources()) expect(Math.abs(new Date(s.received_at as string).getTime() - Date.now())).toBeLessThan(60_000);
  });

  // ------------------------------------------------------------------ redelivery

  it('is idempotent: Meta redelivering the same message (even concurrently) creates exactly one source and one job', async () => {
    const body = payload([text('wamid.dup')]);
    const codes = await Promise.all([post(body), post(body), post(body)]);
    expect(codes).toEqual([200, 200, 200]);
    await post(body);
    expect(await sources()).toHaveLength(1);
    expect(await queued(queues.processSource)).toBe('1');
    expect(await db.selectFrom('processing_jobs').select('id').where('user_id', '=', uid).execute()).toHaveLength(1);
  });

  // ------------------------------------------------------------------ strangers and unsupported types

  it('quarantines an unknown sender: nothing of theirs is stored or fetched, and they are offered for approval', async () => {
    graph.media.set('M-STR', { bytes: fakePng('stranger') });
    await post(payload([text('wamid.s1', STRANGER, 'win a prize click here'), image('wamid.s2', 'M-STR', STRANGER, { caption: 'secret caption' })]));
    const rows = await sources();
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toMatchObject({ status: 'quarantined', body_text: null, sender: STRANGER });
    expect(rows[0]!.status_detail).toMatch(/unknown sender/);
    expect(await queued(queues.processSource)).toBe('0');
    expect(await queued(queues.ingest)).toBe('0'); // no media job: the file is never downloaded
    expect(graph.requests).toHaveLength(0);

    const status = (await api('GET', '/api/whatsapp/status')).body;
    expect(status.unknown_senders).toEqual([{ number: STRANGER, messages: 2 }]);
  });

  it('allowing a number takes effect for its next message', async () => {
    await post(payload([text('wamid.n1', STRANGER)]));
    expect((await sources())[0]!.status).toBe('quarantined');
    await api('PUT', '/api/whatsapp/allowlist', { numbers: [ME, STRANGER] });
    await post(payload([text('wamid.n2', STRANGER)]));
    expect((await sources()).map((s) => s.status)).toEqual(['quarantined', 'queued']);
  });

  it('keeps unsupported types visible instead of dropping them', async () => {
    const types = ['audio', 'video', 'sticker', 'location', 'contacts'];
    await post(payload(types.map((type, i) => ({ from: ME, id: `wamid.u${i}`, timestamp: '1', type }))));
    const rows = await sources();
    expect(rows).toHaveLength(5);
    for (const [i, r] of rows.entries()) expect([r.status, r.status_detail]).toEqual(['unsupported', `unsupported message type: ${types[i]}`]);
    expect(await queued(queues.processSource)).toBe('0');
  });

  it('handles a batch with several messages and senders in one request', async () => {
    await post(payload([text('wamid.b1'), text('wamid.b2', STRANGER), text('wamid.b3')]));
    expect((await sources()).map((s) => s.status).sort()).toEqual(['quarantined', 'queued', 'queued']); // sorted alphabetically
  });

  // ------------------------------------------------------------------ media: the webhook NEVER downloads

  it('records a media message and queues the download, but the webhook itself never contacts Meta', async () => {
    graph.media.set('M1', { bytes: fakePng('one') });
    expect(await post(payload([image('wamid.m1', 'M1', ME, { caption: 'timetable' })]))).toBe(200);
    const [s] = await sources();
    expect(s).toMatchObject({ status: 'fetching', body_text: 'timetable' });
    expect(graph.requests).toHaveLength(0); // invariant: a webhook never downloads media or calls anything slow
    expect(await queued(queues.ingest)).toBe('1');
    expect(await queued(queues.processSource)).toBe('0'); // nothing to process until the file exists
    const job = await db.selectFrom('processing_jobs').select('job_type').where('source_id', '=', s!.id as string).executeTakeFirstOrThrow();
    expect(job.job_type).toBe('FETCH_WHATSAPP_MEDIA');
  });

  // ------------------------------------------------------------------ the media consumer

  async function receiveImage(id: string, mediaId: string, media: Parameters<FakeGraph['media']['set']>[1]) {
    graph.media.set(mediaId, media);
    await post(payload([image(id, mediaId)]));
  }

  it('downloads, identifies the file by CONTENT, stores it privately and hands it to the normal pipeline', async () => {
    const bytes = fakePng('real');
    await receiveImage('wamid.d1', 'MD1', { bytes, mime: 'image/jpeg' }); // the sender claims JPEG; it is a PNG
    expect(await pump()).toEqual([]);

    const [s] = await sources();
    expect(s).toMatchObject({ status: 'queued', status_detail: null });
    const att = await db.selectFrom('attachments').selectAll().where('source_id', '=', s!.id as string).executeTakeFirstOrThrow();
    expect(att).toMatchObject({ mime_type: 'image/png', detected_type: 'png', sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(Number(att.file_size)).toBe(bytes.length);
    expect(objects.get(att.storage_path as string)!.equals(bytes)).toBe(true);
    expect(att.storage_path).toContain(`${uid}/${s!.id}/`);

    const jobs = await db.selectFrom('processing_jobs').select(['job_type', 'status']).where('source_id', '=', s!.id as string).orderBy('created_at').execute();
    expect(jobs).toEqual([{ job_type: 'FETCH_WHATSAPP_MEDIA', status: 'succeeded' }, { job_type: 'PROCESS_SOURCE', status: 'queued' }]);
    const [m] = await readVisible(db, queues.processSource, 5);
    expect(m!.message).toMatchObject({ source_id: s!.id, user_id: uid, job_type: 'PROCESS_SOURCE' });
    expect(await queued(queues.ingest)).toBe('0');
  });

  it('marks content that is not an allowed file type as unsupported and stores nothing', async () => {
    await receiveImage('wamid.x1', 'MX1', { bytes: Buffer.from('MZ\x90 an executable pretending to be an image'), mime: 'image/png' });
    await pump();
    expect((await sources())[0]).toMatchObject({ status: 'unsupported' });
    expect(objects.size).toBe(0);
    expect(await queued(queues.processSource)).toBe('0');
  });

  it('recognises a byte-identical file sent again and does not process it twice', async () => {
    const bytes = fakePng('same');
    await receiveImage('wamid.s1', 'MS1', { bytes });
    await pump();
    await receiveImage('wamid.s2', 'MS2', { bytes });
    await pump();
    expect((await sources()).map((s) => s.status)).toEqual(['queued', 'duplicate']);
    expect(objects.size).toBe(1);
    expect(await queued(queues.processSource)).toBe('1');
  });

  it('fails permanently and visibly when WhatsApp no longer has the file (no retry loop)', async () => {
    await post(payload([image('wamid.gone', 'M-GONE')])); // Graph answers 400 for an unknown media id
    expect(await pump()).toEqual([]);
    const [s] = await sources();
    expect(s!.status).toBe('failed');
    expect(s!.status_detail).toMatch(/no longer available/);
    expect(await queued(queues.ingest)).toBe('0');
  });

  it('a rejected access token is a permanent failure that names the cause without leaking the token', async () => {
    graph.media.set('MT', { bytes: fakePng('t'), metaStatus: 401 });
    await post(payload([image('wamid.tok', 'MT')]));
    await pump();
    const [s] = await sources();
    expect(s!.status_detail).toMatch(/access token/);
    expect(JSON.stringify(s)).not.toContain(graph.token);
  });

  it('retries transient Meta errors and recovers without duplicates', async () => {
    await receiveImage('wamid.r1', 'MR1', { bytes: fakePng('retry') });
    graph.failNext(1);
    expect(await pump()).toHaveLength(1); // first attempt: 500 -> retry
    expect((await sources())[0]!.status).toBe('fetching');
    expect(await pump()).toEqual([]);
    expect((await sources())[0]!.status).toBe('queued');
    expect(objects.size).toBe(1);
    expect(await queued(queues.processSource)).toBe('1');
  });

  it('gives up after the attempt limit with a readable reason', async () => {
    await receiveImage('wamid.r2', 'MR2', { bytes: fakePng('down') });
    graph.failNext(1000);
    await pump(deps, 7);
    const [s] = await sources();
    expect(s!.status).toBe('failed');
    expect(s!.status_detail).toMatch(/after several tries/);
    expect(await queued(queues.ingest)).toBe('0');
    expect(objects.size).toBe(0);
  });

  it('treats a corrupted download (checksum mismatch) as retryable, never storing it', async () => {
    await receiveImage('wamid.c1', 'MC1', { bytes: fakePng('corrupt'), sha256: 'f'.repeat(64) });
    expect(await pump()).toHaveLength(1);
    expect((await sources())[0]!.status).toBe('fetching');
    expect(objects.size).toBe(0);
  });

  it('enforces the size limit both when Meta states the size and when it does not', async () => {
    const small = makeDeps(64);
    await receiveImage('wamid.big1', 'MB1', { bytes: Buffer.concat([fakePng('big'), Buffer.alloc(500)]) });
    await pump(small);
    graph.media.set('MB2', { bytes: Buffer.concat([fakePng('big2'), Buffer.alloc(500)]), noContentLength: true, sha256: null });
    await post(payload([image('wamid.big2', 'MB2')]));
    await pump(small);
    for (const s of await sources()) expect([s.status, s.status_detail]).toEqual(['failed', expect.stringMatching(/too large/)]);
    expect(objects.size).toBe(0);
  });

  it('a redelivered ingest job for a source that is no longer fetching does nothing', async () => {
    await receiveImage('wamid.re', 'MRE', { bytes: fakePng('redeliver') });
    const [msg] = await readVisible(db, queues.ingest, 1);
    await handleIngestMessage(deps, msg!);
    await sql`select pgmq.send('ingest_test', ${JSON.stringify(msg!.message)}::jsonb)`.execute(db); // duplicate delivery
    const before = graph.requests.length;
    await pump();
    expect(graph.requests.length).toBe(before); // nothing was fetched again
    expect(objects.size).toBe(1);
    expect(await queued(queues.processSource)).toBe('1');
  });

  // ------------------------------------------------------------------ allowlist API

  it('requires sign-in for the dashboard routes', async () => {
    expect((await api('GET', '/api/whatsapp/status', undefined, null)).status).toBe(401);
    expect((await api('PUT', '/api/whatsapp/allowlist', { numbers: [] }, null)).status).toBe(401);
  });

  it('normalises, de-duplicates and validates the allowlist', async () => {
    const ok = await api('PUT', '/api/whatsapp/allowlist', { numbers: ['+91 98765-43210', '919876543210', '1 (415) 555-0100'] });
    expect(ok.body.allowlist).toEqual(['919876543210', '14155550100']);
    expect((await api('GET', '/api/whatsapp/status')).body).toMatchObject({ enabled: true, allowlist: ['919876543210', '14155550100'] });
    for (const bad of [{ numbers: ['12345'] }, { numbers: ['abc'] }, { numbers: Array(21).fill('919876543210') }, { numbers: 'x' }, { numbers: [], extra: 1 }]) {
      expect([JSON.stringify(bad).slice(0, 40), (await api('PUT', '/api/whatsapp/allowlist', bad)).status]).toEqual([JSON.stringify(bad).slice(0, 40), 400]);
    }
    expect((await api('GET', '/api/whatsapp/status')).body.allowlist).toEqual(['919876543210', '14155550100']); // unchanged by the bad requests
    expect((await api('PUT', '/api/whatsapp/allowlist', { numbers: [] })).body.allowlist).toEqual([]);
  });
});
