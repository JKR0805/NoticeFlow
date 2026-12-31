import express, { type NextFunction, type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { errorHandler, notFound } from '../../app.js';
import type { Db } from '../../db/client.js';
import { logger } from '../../logger.js';
import { requestLog } from '../../middleware/requestLog.js';
import type { ObjectStore } from '../../storage.js';
import { calendarRouter } from '../calendar/routes.js';
import { eventIdForRecord } from '../calendar/eventMapping.js';
import { filesRouter } from '../files/routes.js';
import { jobsRouter } from '../jobs/routes.js';
import { DEFAULT_JOB_QUEUES, type JobQueues } from '../jobs/service.js';
import { healthRouter } from '../ops/health.js';
import { opsRouter } from '../ops/routes.js';
import { profileRouter } from '../profile/routes.js';
import { recordsRouter } from '../records/routes.js';
import { HttpError } from '../records/service.js';
import { sourcesRouter } from '../sources/routes.js';
import type { DemoCalendar } from './calendar.js';
import type { DemoConfig } from './config.js';
import { EXTRA_SAMPLES, enqueueSample, keyFromStoragePath, sampleFile, storagePathFor } from './seed.js';
import { demoCalendarId, type DemoSessions } from './sessions.js';

/** Requests per minute. Reads allow for the app's own polling in a few tabs; `newSessions` is per ten minutes. */
export const LIMITS = { perAddress: 600, reads: 300, writes: 40, samples: 6, newSessions: 20 };

export interface DemoAppDeps {
  cfg: Pick<DemoConfig, 'TRUST_PROXY_HOPS' | 'WEB_DIST'>; db: Db; sessions: DemoSessions; calendar: DemoCalendar;
  queues?: JobQueues; limits?: typeof LIMITS;
}

/** Bundled files only: nothing a visitor sends is ever stored. */
const store: ObjectStore = {
  put: async () => { throw new Error('the demo stores no files'); },
  remove: async () => undefined,
  signedUrl: async (path) => `/api/demo/files/${keyFromStoragePath(path)}`,
};

/**
 * The public demo. It lists the routes it offers one by one, so a route added to the private app is not public by
 * accident. Uploads, Google sign-in, Telegram, WhatsApp, webhooks and the worker's internal API do not exist here.
 */
export function createDemoApp({ cfg, db, sessions, calendar, queues = DEFAULT_JOB_QUEUES, limits = LIMITS }: DemoAppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.TRUST_PROXY_HOPS);
  // Everything is same-origin. The upgrade directive would only break plain http on localhost.
  app.use(helmet({ contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } } }));
  app.use(requestLog(logger));

  const limit = (perWindow: number, key?: 'user', minutes = 1) => rateLimit({
    windowMs: minutes * 60_000, limit: perWindow, standardHeaders: 'draft-7', legacyHeaders: false,
    keyGenerator: (req, res) => (key === 'user' ? (res.locals.userId as string) : ipKeyGenerator(req.ip ?? '')),
    handler: (_req, res) => void res.status(429).json({ error: 'Too many requests. Please slow down and try again in a minute.' }),
  });

  app.use(healthRouter({ db, workerMode: 'simulated', readyLimit: limit(60) }));
  app.use('/api', limit(limits.perAddress));
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  app.post('/api/demo/session', limit(limits.newSessions, undefined, 10), async (_req, res) => {
    try {
      res.status(201).json(await sessions.create());
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      res.status(e.status).json({ error: e.message });
    }
  });

  // The iframe and <img> that show these cannot send a token. They are the same synthetic samples for everyone.
  app.get('/api/demo/files/:key', (req, res) => {
    const f = sampleFile(req.params.key);
    if (!f) return void res.status(404).json({ error: 'not found' });
    res.removeHeader('Content-Security-Policy'); // the browser's PDF viewer does not work under object-src 'none'
    res.set({ 'Content-Type': f.mime, 'Content-Disposition': 'inline', 'Cache-Control': 'public, max-age=3600' });
    res.sendFile(f.path);
  });

  const user = (req: Request, res: Response, next: NextFunction) => {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const userId = token ? sessions.verify(token) : null;
    if (!userId) return void res.status(401).json({ error: 'demo session expired' });
    res.locals.userId = userId;
    next();
  };
  const reads = limit(limits.reads, 'user');
  const writes = limit(limits.writes, 'user');
  const api = express.Router();
  api.use(user, reads, (req, res, next) => (req.method === 'GET' ? next() : writes(req, res, next)), express.json({ limit: '20kb' }));

  api.use('/sources', sourcesRouter({ db }));
  api.use('/records', recordsRouter({ db }));
  api.use('/attachments', filesRouter({ db, store }));
  api.use('/profile', profileRouter({ db }));
  api.use('/jobs', jobsRouter({ db, retry: { queues, canRun: (t) => !t.startsWith('FETCH_') } }));
  api.use('/ops', opsRouter({ db, workerMode: 'simulated' }));
  api.use('/calendar', calendarRouter({ db, queue: queues.calendar }));
  api.get('/google/status', (_req, res) => void res.json({ configured: true, connected: true, calendar_id: demoCalendarId(res.locals.userId as string) }));

  api.get('/demo/samples', (_req, res) => void res.json({ samples: EXTRA_SAMPLES }));
  api.post('/demo/samples', limit(limits.samples, 'user'), async (req, res) => {
    const userId = res.locals.userId as string;
    const id = z.enum(EXTRA_SAMPLES.map((s) => s.id) as ['multipage', 'canteen']).safeParse((req.body as { id?: unknown } | undefined)?.id);
    if (!id.success) return void res.status(400).json({ error: 'unknown sample' });
    const existing = await db.selectFrom('attachments').select('source_id').where('user_id', '=', userId).where('storage_path', '=', storagePathFor(id.data)).executeTakeFirst();
    if (existing) return void res.json({ source_id: existing.source_id, duplicate: true });
    res.status(201).json({ source_id: await db.transaction().execute((trx) => enqueueSample(trx, userId, id.data, queues.processSource)) });
  });

  api.get('/demo/calendar', (_req, res) => void res.json({ events: calendar.list(demoCalendarId(res.locals.userId as string)) }));
  api.post('/demo/calendar/external-edit', async (req, res) => {
    const userId = res.locals.userId as string;
    const id = z.string().uuid().safeParse((req.body as { record_id?: unknown } | undefined)?.record_id);
    if (!id.success) return void res.status(400).json({ error: 'invalid record id' });
    const link = await db.selectFrom('calendar_links').select('sync_status').where('record_id', '=', id.data).where('user_id', '=', userId).executeTakeFirst();
    if (link?.sync_status !== 'synced') return void res.status(409).json({ error: 'This record is not on the calendar.' });
    calendar.externalEdit(demoCalendarId(userId), eventIdForRecord(id.data));
    res.json({ edited: true });
  });

  api.use((_req, res) => void res.status(403).json({ error: 'This is switched off in the public demo.' }));
  app.use('/api', api);

  app.use('/assets', express.static(`${cfg.WEB_DIST}/assets`, { immutable: true, maxAge: '1y' }));
  app.use(express.static(cfg.WEB_DIST, { extensions: ['html'] }));
  app.use(notFound, errorHandler);
  return app;
}
