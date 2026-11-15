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
const { TelegramClient } = await import('./modules/telegram/client.js');
const { runTelegramPoller } = await import('./modules/telegram/poll.js');
const { runTelegramOutConsumer } = await import('./modules/telegram/out.js');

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
const telegram = cfg.TELEGRAM_BOT_ENABLED ? new TelegramClient(cfg.TELEGRAM_BOT_TOKEN!) : undefined;
const app = createApp({
  cfg,
  telegram,
  db,
  store,
  verifyJwt: createSupabaseVerifier(cfg),
  google: oauth && encKey ? { oauth, encKey, keyVersion: KEY_VERSION, scope: cfg.GOOGLE_CALENDAR_SCOPE, calendarName: cfg.GOOGLE_CALENDAR_NAME } : undefined,
});

const abort = new AbortController();
const consumer = runResultsConsumer({ db, log: logger, validate: createResultValidator() }, abort.signal);
// Media downloads for WhatsApp (webhook mounted by createApp when enabled) and Telegram (long-polling below).
const ingestConsumer =
  cfg.WHATSAPP_WEBHOOK_ENABLED || telegram
    ? runIngestConsumer(
        {
          db, log: logger, store, maxBytes: cfg.MAX_FILE_SIZE_MB * 1024 * 1024, telegram,
          graph: cfg.WHATSAPP_WEBHOOK_ENABLED ? new GraphClient(cfg.WHATSAPP_ACCESS_TOKEN!, cfg.META_GRAPH_API_VERSION!) : undefined,
        },
        abort.signal,
      )
    : Promise.resolve();
const tgDeps = telegram && { db, log: logger, userId: cfg.ALLOWED_USER_ID, client: telegram, webOrigin: cfg.WEB_ORIGIN };
const telegramPoller = tgDeps ? runTelegramPoller({ ...tgDeps, maxVoiceSeconds: cfg.TELEGRAM_MAX_VOICE_SECONDS }, abort.signal) : Promise.resolve();
const telegramOut = tgDeps ? runTelegramOutConsumer(tgDeps, abort.signal) : Promise.resolve();
if (!telegram) logger.info('Telegram bot is disabled (set TELEGRAM_BOT_ENABLED=true and TELEGRAM_BOT_TOKEN to enable it)');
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
  await telegramPoller.catch(() => undefined);
  await telegramOut.catch(() => undefined);
  await close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
