import { createHmac } from 'node:crypto';
import { Router } from 'express';
import type { Config } from '../../config.js';
import { decryptToken, encryptToken, signState, verifyState } from '../../crypto/tokens.js';
import type { Db } from '../../db/client.js';
import { logger } from '../../logger.js';
import { GOOGLE_PROVIDER, tokenAad } from '../calendar/client.js';
import { CalendarApi, type GoogleOAuth } from '../calendar/google.js';

export interface GoogleDeps {
  oauth: GoogleOAuth;
  encKey: Buffer;
  keyVersion: number;
  scope: string;
  calendarName: string;
  makeCalendar?: (accessToken: string) => CalendarApi;
}

const STATE_TTL_MS = 10 * 60 * 1000;
/** The OAuth state is signed with a key DERIVED from the encryption key, so the two uses never share a key. */
const stateKey = (encKey: Buffer) => createHmac('sha256', encKey).update('noticeflow:oauth-state').digest();

type Cfg = Pick<Config, 'ALLOWED_USER_ID' | 'WEB_ORIGIN'>;

/** Authenticated routes (mounted at /api/google). */
export function googleRouter({ cfg, db, google }: { cfg: Cfg; db: Db; google?: GoogleDeps }): Router {
  const router = Router();

  router.get('/status', async (_req, res) => {
    const userId = res.locals.userId as string;
    const row = await db.selectFrom('integrations').select('config').where('user_id', '=', userId).where('kind', '=', 'google_calendar').where('enabled', '=', true).executeTakeFirst();
    const calendarId = (row?.config as { calendar_id?: string } | undefined)?.calendar_id ?? null;
    res.json({ configured: !!google, connected: !!calendarId, calendar_id: calendarId });
  });

  router.post('/connect', (_req, res) => {
    if (!google) return void res.status(503).json({ error: 'Google Calendar is not configured on the server.' });
    const state = signState({ uid: res.locals.userId as string, exp: Date.now() + STATE_TTL_MS }, stateKey(google.encKey));
    res.json({ url: google.oauth.authUrl(state) });
  });

  // Disconnect: revoke at Google, then forget the token. Existing calendar links are kept (history), future syncs fail clearly.
  router.delete('/', async (_req, res) => {
    const userId = res.locals.userId as string;
    if (google) {
      // Best effort: tell Google to invalidate the grant, so removing NoticeFlow here really removes its access.
      // A failure (offline, already revoked, unreadable token) must not stop us deleting our own copy.
      const row = await db.selectFrom('oauth_tokens').select('refresh_token_enc').where('user_id', '=', userId).where('provider', '=', GOOGLE_PROVIDER).executeTakeFirst();
      if (row) {
        try {
          const token = decryptToken(row.refresh_token_enc as Buffer, { [google.keyVersion]: google.encKey }, tokenAad(userId));
          await google.oauth.revoke(token);
        } catch {
          logger.warn('could not revoke the Google token at Google; deleting the local copy anyway');
        }
      }
    }
    await db.transaction().execute(async (trx) => {
      await trx.deleteFrom('oauth_tokens').where('user_id', '=', userId).where('provider', '=', GOOGLE_PROVIDER).execute();
      await trx.updateTable('integrations').set({ enabled: false }).where('user_id', '=', userId).where('kind', '=', 'google_calendar').execute();
    });
    res.json({ connected: false });
  });

  void cfg;
  return router;
}

/** Unauthenticated: Google redirects the BROWSER here. Trust comes from the signed state, never from a header. */
export function googleCallbackRouter({ cfg, db, google }: { cfg: Cfg; db: Db; google?: GoogleDeps }): Router {
  const router = Router();

  router.get('/callback', async (req, res) => {
    // Only a short machine-readable outcome goes into the URL: no codes, tokens or error details.
    const done = (outcome: string) => res.redirect(`${cfg.WEB_ORIGIN}/?google=${outcome}#/`);
    if (!google) return void done('not_configured');

    const state = verifyState(String(req.query.state ?? ''), stateKey(google.encKey));
    if (!state || state.uid !== cfg.ALLOWED_USER_ID) return void done('invalid');
    if (req.query.error) return void done('denied');
    const code = String(req.query.code ?? '');
    if (!code) return void done('invalid');

    try {
      const tok = await google.oauth.exchangeCode(code);
      if (!tok.refresh_token) return void done('no_refresh_token');
      if (!(tok.scope ?? '').split(' ').includes(google.scope)) return void done('missing_permission');

      const existing = await db.selectFrom('integrations').select('config').where('user_id', '=', state.uid).where('kind', '=', 'google_calendar').executeTakeFirst();
      let calendarId = (existing?.config as { calendar_id?: string } | undefined)?.calendar_id;
      if (!calendarId) {
        const profile = await db.selectFrom('profiles').select('timezone').where('user_id', '=', state.uid).executeTakeFirst();
        const api = (google.makeCalendar ?? ((t: string) => new CalendarApi(t)))(tok.access_token);
        calendarId = await api.createCalendar(google.calendarName, (profile?.timezone as string | undefined) ?? 'Asia/Kolkata');
      }

      const blob = encryptToken(tok.refresh_token, google.encKey, tokenAad(state.uid), google.keyVersion);
      await db.transaction().execute(async (trx) => {
        await trx.insertInto('oauth_tokens')
          .values({ user_id: state.uid, provider: GOOGLE_PROVIDER, refresh_token_enc: blob, key_version: google.keyVersion, scopes: [google.scope] })
          .onConflict((oc) => oc.columns(['user_id', 'provider']).doUpdateSet({ refresh_token_enc: blob, key_version: google.keyVersion, scopes: [google.scope] }))
          .execute();
        await trx.insertInto('integrations')
          .values({ user_id: state.uid, kind: 'google_calendar', enabled: true, config: JSON.stringify({ calendar_id: calendarId }) })
          .onConflict((oc) => oc.columns(['user_id', 'kind']).doUpdateSet({ enabled: true, config: JSON.stringify({ calendar_id: calendarId }) }))
          .execute();
      });
      done('connected');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'google connect failed'); // message only: Google error text, never tokens
      done('error');
    }
  });

  return router;
}
