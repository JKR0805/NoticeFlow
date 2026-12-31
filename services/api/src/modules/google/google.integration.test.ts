/**
 * Google connect flow over real HTTP against the real database, with a FAKE Google.
 * Uses a synthetic user and cleans up. Skipped when the local database is not available.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { decryptToken, signState } from '../../crypto/tokens.js';
import { createDb } from '../../db/client.js';
import { TEST_DB_URL, requireDb } from '../../test/testDb.js';
import { FakeGoogle } from '../../test/fakeGoogle.js';
import { tokenAad } from '../calendar/client.js';
import { CalendarApi, GOOGLE_ENDPOINTS, GoogleOAuth } from '../calendar/google.js';
import { createHmac } from 'node:crypto';


const DB_URL = TEST_DB_URL;
async function probe(): Promise<boolean> {
  if (!DB_URL) return false;
  const { db, close } = createDb(DB_URL);
  try {
    await sql`select 1 from oauth_tokens limit 1`.execute(db);
    return true;
  } catch {
    return false;
  } finally {
    await close().catch(() => undefined);
  }
}
const available = requireDb(await probe());

const SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';
const WEB = 'http://web.test';

describe.skipIf(!available)('Google connect flow (integration, fake Google)', () => {
  const { db, close } = createDb(DB_URL);
  const encKey = randomBytes(32);
  const uid = randomUUID();
  const strangerId = randomUUID();
  let fake: FakeGoogle;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let unconfigured: typeof server;
  let base = '';
  let baseNoGoogle = '';

  const build = (withGoogle: boolean) =>
    createApp({
      cfg: { WEB_ORIGIN: WEB, ALLOWED_USER_ID: uid, AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20), MAX_FILE_SIZE_MB: 20 } as never,
      db,
      store: { put: async () => undefined, remove: async () => undefined, signedUrl: async () => 'u' },
      verifyJwt: async (t) => { if (t === 'good') return uid; if (t === 'stranger') return strangerId; throw new Error('bad'); },
      google: withGoogle
        ? {
            oauth: new GoogleOAuth({ clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://api.test/oauth/google/callback', scope: SCOPE }, (...a) => fake.fetch(...a), GOOGLE_ENDPOINTS),
            encKey, keyVersion: 1, scope: SCOPE, calendarName: 'NoticeFlow',
            makeCalendar: (t) => new CalendarApi(t, (...a) => fake.fetch(...a)),
          }
        : undefined,
    });

  async function api(method: string, path: string, body?: unknown, token: string | null = 'good', root = base) {
    const res = await fetch(root + path, {
      method, redirect: 'manual',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, location: res.headers.get('location'), body: (await res.json().catch(() => null)) as any };
  }
  async function newState(): Promise<string> {
    const { body } = await api('POST', '/api/google/connect');
    return new URL(body.url).searchParams.get('state')!;
  }
  const callback = (q: Record<string, string>) => api('GET', `/oauth/google/callback?${new URLSearchParams(q)}`, undefined, null);
  const tokenRow = () => db.selectFrom('oauth_tokens').select(['refresh_token_enc', 'scopes']).where('user_id', '=', uid).where('provider', '=', 'google').executeTakeFirst();
  const integration = () => db.selectFrom('integrations').select(['enabled', 'config']).where('user_id', '=', uid).where('kind', '=', 'google_calendar').executeTakeFirst();

  beforeAll(async () => {
    await sql`insert into auth.users (id, email, aud, role) values (${uid}::uuid, ${`GTEST-${uid.slice(0, 6)}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db);
    server = build(true).listen(0);
    unconfigured = build(false).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    baseNoGoogle = `http://127.0.0.1:${(unconfigured.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    fake = new FakeGoogle();
    await db.deleteFrom('oauth_tokens').where('user_id', '=', uid).execute();
    await db.deleteFrom('integrations').where('user_id', '=', uid).execute();
  });
  afterAll(async () => {
    server.close(); unconfigured.close();
    await sql`delete from auth.users where id = ${uid}::uuid`.execute(db);
    await close();
  });

  it('requires a signed-in allowed user to start the flow', async () => {
    expect((await api('POST', '/api/google/connect', undefined, null)).status).toBe(401);
    expect((await api('POST', '/api/google/connect', undefined, 'stranger')).status).toBe(403);
  });

  it('builds a consent URL that asks for offline access, the narrow scope, and carries a signed state', async () => {
    const { status, body } = await api('POST', '/api/google/connect');
    expect(status).toBe(200);
    const u = new URL(body.url);
    expect(u.origin + u.pathname).toBe(GOOGLE_ENDPOINTS.auth);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: 'cid', response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
      redirect_uri: 'http://api.test/oauth/google/callback',
    });
    expect(u.searchParams.get('state')).toMatch(/\./);
    expect(body.url).not.toContain('secret'); // the client secret never appears in a browser URL
  });

  it('stores the refresh token ENCRYPTED, creates the dedicated calendar, and redirects with a bare outcome', async () => {
    const { status, location } = await callback({ code: 'good-code', state: await newState() });
    expect(status).toBe(302);
    expect(location).toBe(`${WEB}/?google=connected#/`);
    expect(location).not.toMatch(/code=|token|rt-secret/);

    const row = await tokenRow();
    expect(Buffer.from(row!.refresh_token_enc as Buffer).toString('latin1')).not.toContain('rt-secret');
    expect(decryptToken(row!.refresh_token_enc as Buffer, { 1: encKey }, tokenAad(uid))).toBe('rt-secret-1');
    expect(row!.scopes).toEqual([SCOPE]);
    expect(await integration()).toMatchObject({ enabled: true, config: { calendar_id: 'cal-1' } });
    expect(fake.calendars).toEqual([{ id: 'cal-1', summary: 'NoticeFlow' }]);
    expect((await api('GET', '/api/google/status')).body).toEqual({ configured: true, connected: true, calendar_id: 'cal-1' });
  });

  it('reconnecting reuses the existing calendar instead of creating another', async () => {
    await callback({ code: 'good-code', state: await newState() });
    await callback({ code: 'good-code', state: await newState() });
    expect(fake.calendars).toHaveLength(1);
    expect(await db.selectFrom('oauth_tokens').select('id').where('user_id', '=', uid).execute()).toHaveLength(1); // upsert, not a second row
  });

  it('rejects forged, missing, expired and other-user states without storing anything', async () => {
    const goodState = await newState();
    const [body, mac] = goodState.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ uid, exp: Date.now() + 60_000, nonce: 'n' })).toString('base64url');
    const derived = createHmac('sha256', encKey).update('noticeflow:oauth-state').digest();
    const cases: Record<string, string> = {
      none: '',
      garbage: 'garbage',
      forged: `${forgedBody}.${mac}`,
      tamperedMac: `${body}.${mac!.slice(0, -2)}AA`,
      wrongKey: signState({ uid, exp: Date.now() + 60_000 }, randomBytes(32)),
      expired: signState({ uid, exp: Date.now() - 1000 }, derived),
      otherUser: signState({ uid: strangerId, exp: Date.now() + 60_000 }, derived),
    };
    for (const [name, state] of Object.entries(cases)) {
      const r = await callback({ code: 'good-code', ...(state ? { state } : {}) });
      expect([name, r.location]).toEqual([name, `${WEB}/?google=invalid#/`]);
    }
    expect(await tokenRow()).toBeUndefined();
    expect(fake.calendars).toHaveLength(0);
    expect(fake.tokenCalls).toBe(0); // Google was never even contacted
  });

  it('handles denial, a missing refresh token, a missing permission and a bad code, storing nothing', async () => {
    expect((await callback({ error: 'access_denied', state: await newState() })).location).toBe(`${WEB}/?google=denied#/`);

    fake.issueRefreshToken = false;
    expect((await callback({ code: 'good-code', state: await newState() })).location).toBe(`${WEB}/?google=no_refresh_token#/`);
    fake.issueRefreshToken = true;

    fake.grantedScope = 'https://www.googleapis.com/auth/userinfo.email';
    expect((await callback({ code: 'good-code', state: await newState() })).location).toBe(`${WEB}/?google=missing_permission#/`);
    fake.grantedScope = SCOPE;

    expect((await callback({ code: 'wrong-code', state: await newState() })).location).toBe(`${WEB}/?google=error#/`);
    expect(await tokenRow()).toBeUndefined();
    expect(await integration()).toBeUndefined();
    expect(fake.calendars).toHaveLength(0);
  });

  it('disconnect revokes the grant AT GOOGLE, removes the stored token and disables the integration', async () => {
    await callback({ code: 'good-code', state: await newState() });
    expect(fake.requests.filter((r) => r.path === '/revoke')).toHaveLength(0);
    expect((await api('DELETE', '/api/google')).body).toEqual({ connected: false });
    expect(fake.requests.filter((r) => r.path === '/revoke')).toHaveLength(1); // the privacy policy promises this
    expect(await tokenRow()).toBeUndefined();
    expect((await integration())!.enabled).toBe(false);
    expect((await api('GET', '/api/google/status')).body).toMatchObject({ connected: false });
  });

  it('still deletes our copy when Google cannot be reached to revoke', async () => {
    await callback({ code: 'good-code', state: await newState() });
    const broken = fake.fetch;
    fake.fetch = (async () => { throw new TypeError('offline'); }) as typeof fetch;
    expect((await api('DELETE', '/api/google')).status).toBe(200);
    fake.fetch = broken;
    expect(await tokenRow()).toBeUndefined();
  });

  it('degrades cleanly when Google is not configured on the server', async () => {
    expect((await api('POST', '/api/google/connect', undefined, 'good', baseNoGoogle)).status).toBe(503);
    expect((await api('GET', '/oauth/google/callback?code=x&state=y', undefined, null, baseNoGoogle)).location).toBe(`${WEB}/?google=not_configured#/`);
    expect((await api('GET', '/api/google/status', undefined, 'good', baseNoGoogle)).body).toMatchObject({ configured: false, connected: false });
  });

  it('the Calendar approval routes validate input and require a connection', async () => {
    expect((await api('POST', '/api/calendar/create', {})).status).toBe(400);
    expect((await api('POST', '/api/calendar/create', { record_ids: ['nope'] })).status).toBe(400);
    expect((await api('POST', '/api/calendar/create', { record_ids: Array(101).fill(randomUUID()) })).status).toBe(400);
    expect((await api('POST', '/api/calendar/update', { record_id: 'x' })).status).toBe(400);
    expect((await api('POST', '/api/calendar/resolve', { record_id: randomUUID(), resolution: 'nuke' })).status).toBe(400);
    const notConnected = await api('POST', '/api/calendar/create', { record_ids: [randomUUID()] });
    expect([notConnected.status, notConnected.body.error]).toEqual([409, expect.stringMatching(/Connect Google/)]);
    expect((await api('POST', '/api/calendar/create', { record_ids: [randomUUID()] }, null)).status).toBe(401);
  });
});
