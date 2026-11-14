import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

// Repo-root .env (shared by api, worker and web). Real env vars win.
dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });

const { loadConfig } = await import('./config.js');
const { createDb } = await import('./db/client.js');
const { logger } = await import('./logger.js');
const { createApp } = await import('./app.js');
const { createSupabaseStore } = await import('./storage.js');
const { createSupabaseVerifier } = await import('./middleware/auth.js');
const { createResultValidator, runResultsConsumer } = await import('./queue/results.js');

const { parseKey } = await import('./crypto/tokens.js');
const { GoogleOAuth } = await import('./modules/calendar/google.js');
const { createCalendarClientFactory } = await import('./modules/calendar/client.js');
const { runCalendarConsumer } = await import('./queue/calendar.js');
const { runIngestConsumer } = await import('./queue/ingest.js');
const { GraphClient } = await import('./modules/whatsapp/graph.js');

const cfg = loadConfig();
const { db, close } = createDb(cfg.DATABASE_URL);

// Google Calendar is optional: all four settings must be present, otherwise Calendar routes answer 503.
const googleConfigured = !!(cfg.GOOGLE_CLIENT_ID && cfg.GOOGLE_CLIENT_SECRET && cfg.GOOGLE_REDIRECT_URI && cfg.TOKEN_ENCRYPTION_KEY);
const oauth = googleConfigured
  ? new GoogleOAuth({ clientId: cfg.GOOGLE_CLIENT_ID!, clientSecret: cfg.GOOGLE_CLIENT_SECRET!, redirectUri: cfg.GOOGLE_REDIRECT_URI!, scope: cfg.GOOGLE_CALENDAR_SCOPE })
  : undefined;
const encKey = cfg.TOKEN_ENCRYPTION_KEY ? parseKey(cfg.TOKEN_ENCRYPTION_KEY) : undefined;
const KEY_VERSION = 1;
if (!googleConfigured) logger.info('Google Calendar is not configured (set GOOGLE_* and TOKEN_ENCRYPTION_KEY to enable it)');

const store = createSupabaseStore(cfg);
const app = createApp({
  cfg,
  db,
  store,
  verifyJwt: createSupabaseVerifier(cfg),
  google: oauth && encKey ? { oauth, encKey, keyVersion: KEY_VERSION, scope: cfg.GOOGLE_CALENDAR_SCOPE, calendarName: cfg.GOOGLE_CALENDAR_NAME } : undefined,
});

const abort = new AbortController();
const consumer = runResultsConsumer({ db, log: logger, validate: createResultValidator() }, abort.signal);
// WhatsApp (receive-only). The webhook is mounted by createApp only when enabled; this consumer downloads the media.
const ingestConsumer = cfg.WHATSAPP_WEBHOOK_ENABLED
  ? runIngestConsumer(
      { db, log: logger, store, maxBytes: cfg.MAX_FILE_SIZE_MB * 1024 * 1024, graph: new GraphClient(cfg.WHATSAPP_ACCESS_TOKEN!, cfg.META_GRAPH_API_VERSION!) },
      abort.signal,
    )
  : Promise.resolve();
if (!cfg.WHATSAPP_WEBHOOK_ENABLED) logger.info('WhatsApp webhook is disabled (set WHATSAPP_WEBHOOK_ENABLED=true and the WHATSAPP_* settings to enable it)');
const calendarConsumer =
  oauth && encKey
    ? runCalendarConsumer({ db, log: logger, getCalendar: createCalendarClientFactory(db, oauth, { [KEY_VERSION]: encKey }) }, abort.signal)
    : Promise.resolve();

const server = app.listen(cfg.PORT, () => logger.info({ port: cfg.PORT }, 'api listening'));

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  abort.abort();
  server.close();
  await consumer.catch(() => undefined);
  await calendarConsumer.catch(() => undefined);
  await ingestConsumer.catch(() => undefined);
  await close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
