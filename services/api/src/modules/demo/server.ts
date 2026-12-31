import { createDb } from '../../db/client.js';
import { logger } from '../../logger.js';
import { runCalendarConsumer } from '../../queue/calendar.js';
import { createResultValidator, runResultsConsumer } from '../../queue/results.js';
import { sleep } from '../../queue/retry.js';
import { stopOnSignal } from '../../shutdown.js';
import { REQUIRED_QUEUES } from '../ops/health.js';
import { LIMITS, createDemoApp } from './app.js';
import { DemoCalendar } from './calendar.js';
import { assertDemoDatabase, loadDemoConfig } from './config.js';
import { runDemoProcessor } from './processor.js';
import { DemoSessions, demoCalendarId } from './sessions.js';

const SWEEP_MS = 5 * 60_000;

/** One process, one instance: sessions and the simulated calendar live in its memory. */
export async function startDemoServer(): Promise<void> {
  const cfg = loadDemoConfig();
  const { db, close } = createDb(cfg.DATABASE_URL);
  await assertDemoDatabase(db);

  const calendar = new DemoCalendar();
  const sessions = new DemoSessions(db, calendar, { ttlMinutes: cfg.DEMO_SESSION_TTL_MINUTES, maxSessions: cfg.DEMO_MAX_SESSIONS });
  await sessions.reset(REQUIRED_QUEUES);

  const abort = new AbortController();
  const sweeper = async () => {
    while (!abort.signal.aborted) {
      await sleep(SWEEP_MS, abort.signal);
      if (abort.signal.aborted) return;
      try {
        const removed = await sessions.sweep();
        await sessions.trimArchives(REQUIRED_QUEUES);
        if (removed) logger.info({ removed }, 'expired demo workspaces deleted');
      } catch (err) {
        logger.error({ err }, 'demo cleanup failed; trying again later');
      }
    }
  };
  const tasks = [
    runResultsConsumer({ db, log: logger, validate: createResultValidator() }, abort.signal, 1000),
    runCalendarConsumer({ db, log: logger, getCalendar: async (userId) => ({ api: calendar, calendarId: demoCalendarId(userId) }) }, abort.signal, 1000),
    runDemoProcessor({ db, log: logger, processingMs: cfg.DEMO_PROCESSING_MS }, abort.signal),
    sweeper(),
  ];
  const server = createDemoApp({ cfg, db, sessions, calendar, limits: { ...LIMITS, newSessions: cfg.DEMO_SESSIONS_PER_ADDRESS } }).listen(cfg.PORT, () => logger.info({ port: cfg.PORT, mode: 'demo' }, 'demo listening'));
  stopOnSignal({ server, abort, tasks, close, log: logger });
}
