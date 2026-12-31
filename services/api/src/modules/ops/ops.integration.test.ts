import { randomUUID } from 'node:crypto';
import http, { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { createDb } from '../../db/client.js';
import { closeServer, settleWithin } from '../../shutdown.js';
import { TEST_DB_URL, requireDb, testDbAvailable } from '../../test/testDb.js';
import { checkReadiness } from './health.js';

const available = requireDb(await testDbAvailable('worker_heartbeats'));
const cfg = (uid: string) => ({ WEB_ORIGIN: 'http://x', ALLOWED_USER_ID: uid, AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20), MAX_FILE_SIZE_MB: 20 }) as never;
const store = { put: async () => undefined, remove: async () => undefined, signedUrl: async (p: string) => p };
const listen = (db: ReturnType<typeof createDb>['db'], uid: string) => {
  const server = createApp({ cfg: cfg(uid), db, store, verifyJwt: async (t) => { if (t === 'good') return uid; throw new Error('bad'); } }).listen(0);
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

describe.skipIf(!available)('health, readiness and ops status (integration)', () => {
  const { db, close } = createDb(TEST_DB_URL);
  const uid = randomUUID();
  const worker = `test-${uid}`;
  const { server, base } = listen(db, uid);
  const beat = (ageSeconds: number) => sql`
    insert into worker_heartbeats (worker_id, provider, daily_budget, version, last_seen_at) values (${worker}, 'cloudflare', 8000, 'abc', clock_timestamp() - make_interval(secs => ${ageSeconds}))
    on conflict (worker_id) do update set last_seen_at = excluded.last_seen_at`.execute(db);

  beforeAll(() => sql`insert into auth.users (id, email, aud, role) values (${uid}::uuid, ${`ops-${uid}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db));
  beforeEach(() => sql`delete from worker_heartbeats where worker_id like 'test-%'`.execute(db));
  afterAll(async () => {
    server.close();
    await sql`delete from worker_heartbeats where worker_id = ${worker}`.execute(db);
    await sql`delete from auth.users where id = ${uid}::uuid`.execute(db);
    await close();
  });

  it('is ready only while the worker heartbeat is fresh', async () => {
    await beat(5);
    const ok = await fetch(`${base}/ready`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'ok', checks: { database: { status: 'ok' }, queues: { status: 'ok' }, worker: { status: 'ok' } } });
    await beat(120);
    const stale = await fetch(`${base}/ready`);
    expect(stale.status).toBe(503);
    expect(await stale.json()).toMatchObject({ status: 'degraded', checks: { database: { status: 'ok' }, worker: { status: 'error' } } });
    expect((await checkReadiness(db, 'simulated')).checks.worker.status).toBe('simulated');
  });

  it('stays alive but not ready when the database is down', async () => {
    const dead = createDb('postgresql://postgres:secretpw@127.0.0.1:1/postgres');
    const s = listen(dead.db, uid);
    expect((await fetch(`${s.base}/health`)).status).toBe(200);
    const res = await fetch(`${s.base}/ready`);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text).checks.database.status).toBe('error');
    expect(text).not.toContain('secretpw');
    s.server.close();
    await dead.close();
  });

  it('ops status needs sign-in and reports queues, worker, and today\'s spend against the worker\'s own budget', async () => {
    expect((await fetch(`${base}/api/ops/status`)).status).toBe(401);
    await beat(3);
    await db.insertInto('model_usage').values([
      { user_id: uid, provider: 'cloudflare', model: 'm', requests: 2, neurons: 480.5 },
      { user_id: uid, provider: 'cloudflare', model: '@cf/openai/whisper-large-v3-turbo, m', requests: 2, neurons: 19.5, error_type: 'ProviderError' },
      { user_id: uid, provider: 'cloudflare', model: 'm', requests: 9, neurons: 5000, created_at: new Date(Date.now() - 48 * 3600e3) }, // another day
    ]).execute();
    const body = (await (await fetch(`${base}/api/ops/status`, { headers: { Authorization: 'Bearer good' } })).json()) as any;
    expect(body.worker).toMatchObject({ status: 'online', provider: 'cloudflare' });
    expect(body.spend).toMatchObject({ used_today: 500, daily_budget: 8000, remaining: 7500, requests_today: 4, failed_attempts_today: 1, voice_jobs_today: 1 });
    expect(body.queues.map((q: any) => q.queue)).toContain('process_source');
    for (const q of body.queues) expect(q).toMatchObject({ pending: expect.any(Number), in_flight: expect.any(Number), archived: expect.any(Number) });
    // An empty queue has no oldest message; 0 would read as "something just arrived".
    for (const q of body.queues.filter((x: any) => x.pending === 0)) expect(q.oldest_pending_age_seconds).toBeNull();
  });

  it('echoes a safe request id and replaces an unsafe one', async () => {
    expect((await fetch(`${base}/health`, { headers: { 'X-Request-Id': 'abc-123-def' } })).headers.get('x-request-id')).toBe('abc-123-def');
    expect((await fetch(`${base}/health`, { headers: { 'X-Request-Id': 'bad id {}' } })).headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('graceful shutdown', () => {
  it('lets a request in progress finish, and refuses new ones', async () => {
    const server = createServer((_req, res) => setTimeout(() => res.end('done'), 200)).listen(0);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const slow = fetch(url).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 50));
    const closing = closeServer(server, 5000);
    await expect(new Promise((resolve, reject) => http.get(url, { agent: false }, resolve).on('error', reject))).rejects.toThrow();
    expect(await slow).toBe('done');
    expect(await closing).toBe('drained');
  });
  it('gives up on a request that never ends', async () => {
    const server = createServer(() => undefined).listen(0);
    const hung = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`).catch(() => 'cut');
    await new Promise((r) => setTimeout(r, 50));
    expect(await closeServer(server, 100)).toBe('forced');
    expect(await hung).toBe('cut');
    expect(await settleWithin([new Promise(() => undefined)], 50)).toBe(false);
  });
});
