import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { logger } from './logger.js';
import { createApp } from './app.js';
import { createSupabaseStore } from './storage.js';
import { createSupabaseVerifier } from './middleware/auth.js';
import { createResultValidator, runResultsConsumer } from './queue/results.js';
import { parseKey } from './crypto/tokens.js';
import { GoogleOAuth } from './modules/calendar/google.js';
import { createCalendarClientFactory } from './modules/calendar/client.js';
import { runCalendarConsumer } from './queue/calendar.js';
import { runIngestConsumer } from './queue/ingest.js';
import { GraphClient } from './modules/whatsapp/graph.js';
import { TelegramClient } from './modules/telegram/client.js';
import { runTelegramPoller } from './modules/telegram/poll.js';
import { runTelegramOutConsumer } from './modules/telegram/out.js';
import { stopOnSignal } from './shutdown.js';

/** The real, single-user instance: API, queue consumers and the Telegram poller in one process. */
export function startPrivateServer(): void {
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
  stopOnSignal({ server, abort, tasks: [consumer, calendarConsumer, ingestConsumer, telegramPoller, telegramOut], close, log: logger });
}
