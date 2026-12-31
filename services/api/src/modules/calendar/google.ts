import type { GoogleEventBody } from './eventMapping.js';

/**
 * Minimal Google OAuth + Calendar REST client. `fetch` and base URLs are injectable so the whole
 * sync logic can be tested against a fake Google. Tokens are never logged or put in error messages.
 */

export interface GoogleEndpoints {
  auth: string; token: string; revoke: string; calendar: string;
}
export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  calendar: 'https://www.googleapis.com/calendar/v3',
};

/** The user's Google access is gone (revoked, expired refresh token, deleted client). Retrying cannot help. */
export class GoogleAuthError extends Error {}
/** Temporary trouble (network, 5xx, 429). Safe to retry later. */
export class GoogleTransientError extends Error { readonly jobErrorCode = 'google_unavailable'; }
/** The request was refused for a reason retrying will not change. */
export class GoogleRequestError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
/** If-Match failed (412): the event was changed in Google since we last synced. */
export class PreconditionFailedError extends Error {}
/** The event no longer exists in Google Calendar. */
export class EventNotFoundError extends Error {}

export interface GoogleEvent {
  id: string;
  etag: string;
  status?: string;
  extendedProperties?: { private?: Record<string, string> };
}

type Fetch = typeof fetch;
const TIMEOUT_MS = 30_000; // a hung call must not block the queue consumer (or a shutdown) forever

export interface GoogleAppConfig { clientId: string; clientSecret: string; redirectUri: string; scope: string }

export class GoogleOAuth {
  constructor(private cfg: GoogleAppConfig, private http: Fetch = fetch, private ep: GoogleEndpoints = GOOGLE_ENDPOINTS) {}

  authUrl(state: string): string {
    const q = new URLSearchParams({
      client_id: this.cfg.clientId, redirect_uri: this.cfg.redirectUri, response_type: 'code', scope: this.cfg.scope,
      access_type: 'offline', // we need a refresh token
      prompt: 'consent',      // and Google only returns one when consent is shown
      include_granted_scopes: 'false', state,
    });
    return `${this.ep.auth}?${q}`;
  }

  private async tokenRequest(params: Record<string, string>) {
    let res: Response;
    try {
      res = await this.http(this.ep.token, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, ...params }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new GoogleTransientError('could not reach Google');
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) return body as { access_token: string; refresh_token?: string; expires_in: number; scope?: string };
    if (res.status >= 500 || res.status === 429) throw new GoogleTransientError(`Google token endpoint returned ${res.status}`);
    // invalid_grant = the refresh token was revoked/expired; invalid_client = bad credentials. Neither heals by retrying.
    throw new GoogleAuthError(`Google refused the credentials (${String(body.error ?? res.status)})`);
  }

  exchangeCode(code: string) {
    return this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: this.cfg.redirectUri });
  }
  refreshAccessToken(refreshToken: string) {
    return this.tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }
  async revoke(token: string): Promise<void> {
    await this.http(this.ep.revoke, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }) }).catch(() => undefined);
  }
}

export class CalendarApi {
  constructor(private accessToken: string, private http: Fetch = fetch, private base: string = GOOGLE_ENDPOINTS.calendar) {}

  private async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
    let res: Response;
    try {
      res = await this.http(`${this.base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.accessToken}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new GoogleTransientError('could not reach Google Calendar'); // the request MAY have been applied: callers must reconcile
    }
    const json = await res.json().catch(() => ({}));
    if (res.status === 401) throw new GoogleAuthError('Google rejected the access token');
    if (res.status === 403 && /insufficient|scope/i.test(JSON.stringify(json))) throw new GoogleAuthError('the Google permission does not allow this');
    if (res.status === 429 || res.status >= 500) throw new GoogleTransientError(`Google Calendar returned ${res.status}`);
    return { status: res.status, json };
  }

  /** Create the dedicated calendar (plan §15: events live on a separate NoticeFlow calendar). */
  async createCalendar(summary: string, timeZone: string): Promise<string> {
    const { status, json } = await this.call('POST', '/calendars', { summary, timeZone });
    if (status !== 200 || !json.id) throw new GoogleRequestError(status, 'could not create the calendar');
    return json.id as string;
  }

  /**
   * Insert with OUR id. 409 means an event with this id already exists: either an earlier attempt whose
   * reply we never saw, or someone else's; the caller reconciles with getEvent().
   */
  async insertEvent(calendarId: string, eventId: string, body: GoogleEventBody): Promise<{ created: true; event: GoogleEvent } | { created: false }> {
    const { status, json } = await this.call('POST', `/calendars/${encodeURIComponent(calendarId)}/events`, { ...body, id: eventId });
    if (status === 200) return { created: true, event: json as GoogleEvent };
    if (status === 409) return { created: false };
    throw new GoogleRequestError(status, `Google refused the event (${json?.error?.message ?? status})`);
  }

  async getEvent(calendarId: string, eventId: string): Promise<GoogleEvent> {
    const { status, json } = await this.call('GET', `/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`);
    if (status === 404) throw new EventNotFoundError('event not found');
    if (status !== 200) throw new GoogleRequestError(status, 'could not read the event');
    return json as GoogleEvent;
  }

  /** `etag` makes the update conditional: if the event changed in Google meanwhile we get 412, not an overwrite. */
  async patchEvent(calendarId: string, eventId: string, body: Partial<GoogleEventBody>, etag?: string): Promise<GoogleEvent> {
    const { status, json } = await this.call('PATCH', `/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, body, etag ? { 'If-Match': etag } : {});
    if (status === 412) throw new PreconditionFailedError('the event was changed in Google Calendar');
    if (status === 404 || status === 410) throw new EventNotFoundError('the event was deleted in Google Calendar');
    if (status !== 200) throw new GoogleRequestError(status, `Google refused the update (${json?.error?.message ?? status})`);
    return json as GoogleEvent;
  }
}
