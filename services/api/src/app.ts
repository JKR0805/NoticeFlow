import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import multer from 'multer';
import { sql } from 'kysely';
import type { Config } from './config.js';
import type { Db } from './db/client.js';
import { logger } from './logger.js';
import { requireServiceToken, requireUser, type VerifyJwt } from './middleware/auth.js';
import { internalRouter } from './modules/internal/routes.js';
import { calendarRouter } from './modules/calendar/routes.js';
import { filesRouter } from './modules/files/routes.js';
import { googleCallbackRouter, googleRouter, type GoogleDeps } from './modules/google/routes.js';
import { profileRouter } from './modules/profile/routes.js';
import { recordsRouter } from './modules/records/routes.js';
import { telegramRouter } from './modules/telegram/routes.js';
import type { TelegramClient } from './modules/telegram/client.js';
import { whatsappRouter, whatsappWebhookRouter } from './modules/whatsapp/routes.js';
import type { WhatsappQueues } from './modules/whatsapp/ingest.js';
import { sourcesRouter } from './modules/sources/routes.js';
import { uploadsRouter } from './modules/uploads/routes.js';
import type { ObjectStore } from './storage.js';

export interface AppDeps {
  cfg: Config;
  db: Db;
  store: ObjectStore;
  verifyJwt: VerifyJwt;
  /** Present only when Google credentials and TOKEN_ENCRYPTION_KEY are configured. */
  google?: GoogleDeps;
  /** Override the WhatsApp queue names (tests use dedicated queues so a running worker is never involved). */
  whatsappQueues?: WhatsappQueues;
  /** Present only when the Telegram bot is enabled (used for pairing links). */
  telegram?: TelegramClient;
}

export function createApp({ cfg, db, store, verifyJwt, google, whatsappQueues, telegram }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors({ origin: cfg.WEB_ORIGINS ?? cfg.WEB_ORIGIN, allowedHeaders: ['Authorization', 'Content-Type'] }));

  app.get('/health', async (_req, res) => {
    try {
      await sql`select 1`.execute(db);
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'db_unavailable' });
    }
  });

  // Webhooks verify a signature over the RAW bytes, so they use their own raw-body parser. express.json is only
  // applied per-route below (never globally), which keeps the raw bytes intact for the routes mounted here.
  if (cfg.WHATSAPP_WEBHOOK_ENABLED) app.use('/webhooks/whatsapp', whatsappWebhookRouter({ cfg, db, queues: whatsappQueues }));
  const json = express.json({ limit: '100kb' });

  const user = requireUser(cfg, verifyJwt);
  app.use('/api/uploads', user, uploadsRouter({ cfg, db, store }));
  app.use('/api/sources', user, json, sourcesRouter({ db }));
  app.use('/api/records', user, json, recordsRouter({ db }));
  app.use('/api/attachments', user, filesRouter({ db, store }));
  app.use('/api/profile', user, json, profileRouter({ db }));
  app.use('/api/whatsapp', user, json, whatsappRouter({ cfg, db }));
  app.use('/api/telegram', user, json, telegramRouter({ cfg, db, client: telegram }));
  app.use('/api/calendar', user, json, calendarRouter({ db }));
  app.use('/api/google', user, json, googleRouter({ cfg, db, google }));
  // Google redirects the browser here without our bearer token; the signed `state` is the proof (see the router).
  app.use('/oauth/google', googleCallbackRouter({ cfg, db, google }));
  app.use('/internal', requireServiceToken(cfg), json, internalRouter({ db, store }));

  app.use((_req, res) => void res.status(404).json({ error: 'not found' }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return void res.status(status).json({ error: err.message });
    }
    const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) return void res.status(status).json({ error: 'request rejected' }); // e.g. 413 payload too large
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}
