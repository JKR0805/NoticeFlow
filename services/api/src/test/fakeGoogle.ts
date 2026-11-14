/**
 * An in-memory fake of the parts of Google OAuth + Calendar v3 that NoticeFlow uses. Test-only.
 * It reproduces the behaviours the sync logic depends on: client-chosen event ids (validated, 409 on
 * reuse), ETags with If-Match (412), token refresh/revocation, and failures, including "the change was
 * applied but the reply was lost".
 */
export type FailMode = 'http500' | 'network' | 'lost-reply' | 'http401';

interface Failure { method: string; path: RegExp; mode: FailMode; times: number }
export interface FakeEvent { id: string; etag: string; status: string; summary?: string; [k: string]: unknown }

export class FakeGoogle {
  events = new Map<string, FakeEvent>();
  calendars: { id: string; summary: string }[] = [];
  requests: { method: string; path: string }[] = [];
  refreshTokenValid = true;
  tokenCalls = 0;
  private etagN = 0;
  private failures: Failure[] = [];
  grantedScope = 'https://www.googleapis.com/auth/calendar.app.created';
  issueRefreshToken = true;

  failNext(method: string, path: RegExp, mode: FailMode, times = 1) {
    this.failures.push({ method, path, mode, times });
  }
  /** The user edits the event inside Google Calendar: content and etag change behind NoticeFlow's back. */
  userEdits(calendarId: string, eventId: string, patch: Record<string, unknown>) {
    const e = this.events.get(`${calendarId}/${eventId}`)!;
    Object.assign(e, patch, { etag: this.nextEtag() });
  }
  userDeletes(calendarId: string, eventId: string) {
    this.events.delete(`${calendarId}/${eventId}`);
  }
  eventsOn(calendarId: string) {
    return [...this.events.entries()].filter(([k]) => k.startsWith(`${calendarId}/`)).map(([, v]) => v);
  }
  private nextEtag() {
    return `"etag-${++this.etagN}"`;
  }

  private json(status: number, body: unknown) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const path = url.pathname;
    this.requests.push({ method, path });

    const failure = this.failures.find((f) => f.times > 0 && f.method === method && f.path.test(path));
    if (failure) {
      failure.times--;
      if (failure.mode === 'network') throw new TypeError('fetch failed');
      if (failure.mode === 'http500') return this.json(500, { error: { message: 'backend error' } });
      if (failure.mode === 'http401') return this.json(401, { error: { message: 'invalid credentials' } });
      // 'lost-reply': fall through, apply the change, then drop the response below
    }
    const lose = failure?.mode === 'lost-reply';
    const respond = (status: number, body: unknown) => {
      if (lose) throw new TypeError('fetch failed');
      return this.json(status, body);
    };

    // ---- OAuth
    if (url.host === 'oauth2.googleapis.com' && path === '/token') {
      const p = new URLSearchParams(String(init?.body));
      if (p.get('grant_type') === 'authorization_code') {
        if (p.get('code') !== 'good-code') return this.json(400, { error: 'invalid_grant' });
        this.tokenCalls++;
        return this.json(200, {
          access_token: `at-${this.tokenCalls}`, expires_in: 3600, scope: this.grantedScope,
          ...(this.issueRefreshToken ? { refresh_token: 'rt-secret-1' } : {}),
        });
      }
      if (p.get('grant_type') === 'refresh_token') {
        if (!this.refreshTokenValid || p.get('refresh_token') !== 'rt-secret-1') return this.json(400, { error: 'invalid_grant' });
        this.tokenCalls++;
        return this.json(200, { access_token: `at-${this.tokenCalls}`, expires_in: 3600 });
      }
      return this.json(400, { error: 'unsupported_grant_type' });
    }
    if (url.host === 'oauth2.googleapis.com' && path === '/revoke') return this.json(200, {});

    // ---- Calendar v3
    if (!/^Bearer at-\d+$/.test(headers.get('authorization') ?? '')) return this.json(401, { error: { message: 'bad token' } });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (method === 'POST' && path === '/calendar/v3/calendars') {
      const id = `cal-${this.calendars.length + 1}`;
      this.calendars.push({ id, summary: body.summary });
      return respond(200, { id, summary: body.summary });
    }
    const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(path);
    if (!m) return this.json(404, { error: { message: 'not found' } });
    const cal = decodeURIComponent(m[1]!);
    const key = (id: string) => `${cal}/${id}`;

    if (method === 'POST' && !m[2]) {
      const id = String(body.id ?? '');
      if (!/^[0-9a-v]{5,1024}$/.test(id)) return this.json(400, { error: { message: 'Invalid resource id value.' } });
      if (this.events.has(key(id))) return respond(409, { error: { message: 'The requested identifier already exists.' } });
      const event: FakeEvent = { ...body, id, etag: this.nextEtag(), status: 'confirmed' };
      this.events.set(key(id), event);
      return respond(200, event);
    }
    if (method === 'GET' && m[2]) {
      const e = this.events.get(key(m[2]));
      return e ? respond(200, e) : respond(404, { error: { message: 'Not Found' } });
    }
    if (method === 'PATCH' && m[2]) {
      const e = this.events.get(key(m[2]));
      if (!e) return respond(404, { error: { message: 'Not Found' } });
      const ifMatch = headers.get('if-match');
      if (ifMatch && ifMatch !== e.etag) return respond(412, { error: { message: 'Precondition Failed' } });
      Object.assign(e, body, { etag: this.nextEtag() });
      return respond(200, e);
    }
    return this.json(405, { error: { message: 'unsupported' } });
  };
}
