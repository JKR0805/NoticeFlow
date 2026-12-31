/** Profile API over real HTTP + real Postgres, as a synthetic user (the dev user's profile is never touched). */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { createDb } from '../../db/client.js';
import { TEST_DB_URL, requireDb } from '../../test/testDb.js';
import { matchesProfile } from '../records/profileMatch.js';

const DB_URL = TEST_DB_URL;

async function probe() {
  if (!DB_URL) return false;
  const { db, close } = createDb(DB_URL);
  try { await sql`select 1 from profiles limit 1`.execute(db); return true; } catch { return false; } finally { await close().catch(() => undefined); }
}
const available = requireDb(await probe());

describe.skipIf(!available)('profile API (integration)', () => {
  const { db, close } = createDb(DB_URL);
  const uid = randomUUID();
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let base = '';

  const api = async (method: string, path: string, body?: unknown, token: string | null = 'good') => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  beforeAll(async () => {
    await sql`insert into auth.users (id, email, aud, role) values (${uid}::uuid, ${`PTEST-${uid.slice(0, 6)}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db);
    server = createApp({
      cfg: { WEB_ORIGIN: 'http://x', ALLOWED_USER_ID: uid, AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20), MAX_FILE_SIZE_MB: 20 } as never,
      db,
      store: { put: async () => undefined, remove: async () => undefined, signedUrl: async () => 'u' },
      verifyJwt: async (t) => { if (t === 'good') return uid; throw new Error('bad'); },
    }).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await sql`delete from auth.users where id = ${uid}::uuid`.execute(db);
    await close();
  });

  it('requires sign-in', async () => {
    expect((await api('GET', '/api/profile', undefined, null)).status).toBe(401);
    expect((await api('PUT', '/api/profile', {}, null)).status).toBe(401);
  });

  it('returns an empty profile before anything is saved', async () => {
    expect((await api('GET', '/api/profile')).body.profile).toEqual({ institution: null, department: null, branch: null, section: null, year: null, semester: null });
  });

  it('saves, trims, and reads back; empty text becomes "not set"', async () => {
    const put = await api('PUT', '/api/profile', { institution: '  Sample University ', branch: 'ECE', section: '', year: 3, semester: 5 });
    expect(put.status).toBe(200);
    const get = await api('GET', '/api/profile');
    expect(get.body.profile).toEqual({ institution: 'Sample University', department: null, branch: 'ECE', section: null, year: 3, semester: 5 });
  });

  it('PUT replaces the whole profile (omitted fields are cleared) and does not create a second row', async () => {
    await api('PUT', '/api/profile', { branch: 'CSE', semester: 6 });
    expect((await api('GET', '/api/profile')).body.profile).toMatchObject({ institution: null, branch: 'CSE', semester: 6 });
    expect(await db.selectFrom('profiles').select('user_id').where('user_id', '=', uid).execute()).toHaveLength(1);
  });

  it('rejects bad input with a clear message and changes nothing', async () => {
    await api('PUT', '/api/profile', { branch: 'CSE', semester: 5 });
    for (const bad of [{ semester: 0 }, { semester: 21 }, { semester: 5.5 }, { year: 11 }, { branch: 'x'.repeat(101) }, { semester: '5' }, { user_id: randomUUID() }, { timezone: 'UTC' }]) {
      const r = await api('PUT', '/api/profile', bad);
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 400]);
    }
    expect((await api('GET', '/api/profile')).body.profile).toMatchObject({ branch: 'CSE', semester: 5 });
  });

  it('what is saved is what the pre-selection uses', async () => {
    await api('PUT', '/api/profile', { branch: 'ECE', semester: 5 });
    const p = (await api('GET', '/api/profile')).body.profile;
    expect(matchesProfile({ branch: 'CSE / ECE' }, p)).toBe(true);
    expect(matchesProfile({ branch: 'CSE' }, p)).toBe(false);
    expect(matchesProfile({ semester: 3 }, p)).toBe(false);
  });
});
