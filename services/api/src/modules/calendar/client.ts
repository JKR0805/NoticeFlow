import type { Db } from '../../db/client.js';
import { decryptToken, type KeyRing } from '../../crypto/tokens.js';
import { CalendarApi, GoogleAuthError, type GoogleOAuth } from './google.js';

export const GOOGLE_PROVIDER = 'google';
export const tokenAad = (userId: string) => `${userId}:${GOOGLE_PROVIDER}`;

/** What the sync needs from a calendar. The demo provides an in-memory one. */
export type CalendarPort = Pick<CalendarApi, 'insertEvent' | 'getEvent' | 'patchEvent'>;
export interface CalendarClient { api: CalendarPort; calendarId: string }
export type CalendarClientFactory = (userId: string) => Promise<CalendarClient>;

/**
 * Builds a per-user Calendar client: decrypts the stored refresh token, exchanges it for a short-lived
 * access token (cached until shortly before expiry) and finds the dedicated calendar id.
 * Throws GoogleAuthError when the user has not connected Google or the grant is gone.
 */
export function createCalendarClientFactory(
  db: Db,
  oauth: GoogleOAuth,
  keys: KeyRing,
  make: (accessToken: string) => CalendarApi = (t) => new CalendarApi(t),
): CalendarClientFactory {
  const cache = new Map<string, { token: string; expiresAt: number }>();
  return async (userId) => {
    const integration = await db
      .selectFrom('integrations')
      .select('config')
      .where('user_id', '=', userId)
      .where('kind', '=', 'google_calendar')
      .where('enabled', '=', true)
      .executeTakeFirst();
    const calendarId = (integration?.config as { calendar_id?: string } | undefined)?.calendar_id;
    const tokenRow = await db
      .selectFrom('oauth_tokens')
      .select('refresh_token_enc')
      .where('user_id', '=', userId)
      .where('provider', '=', GOOGLE_PROVIDER)
      .executeTakeFirst();
    if (!calendarId || !tokenRow) throw new GoogleAuthError('Google Calendar is not connected');

    let cached = cache.get(userId);
    if (!cached || cached.expiresAt < Date.now() + 60_000) {
      let refreshToken: string;
      try {
        refreshToken = decryptToken(tokenRow.refresh_token_enc as Buffer, keys, tokenAad(userId));
      } catch {
        // Tampered, wrong key, or copied from another user's row. Retrying cannot fix it: reconnect.
        throw new GoogleAuthError('stored Google credentials are unreadable');
      }
      const fresh = await oauth.refreshAccessToken(refreshToken);
      cached = { token: fresh.access_token, expiresAt: Date.now() + fresh.expires_in * 1000 };
      cache.set(userId, cached);
    }
    return { api: make(cached.token), calendarId };
  };
}
