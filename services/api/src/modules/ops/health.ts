import { Router, type RequestHandler } from 'express';
import { sql } from 'kysely';
import type { Db } from '../../db/client.js';

export const REQUIRED_QUEUES = ['ingest', 'process_source', 'extraction_results', 'calendar_actions', 'telegram_out'] as const;
export const HEARTBEAT_MAX_AGE_SECONDS = 60;
const CHECK_TIMEOUT_MS = 4000;

export type WorkerMode = 'heartbeat' | 'simulated';
type Check = { status: 'ok' | 'error' | 'simulated'; detail?: string };
export interface Readiness { status: 'ok' | 'degraded'; version: string; checks: { database: Check; queues: Check; worker: Check } }

/** The commit this process was built from (Render sets RENDER_GIT_COMMIT; the Docker build sets GIT_SHA). */
export const appVersion = () => process.env.RENDER_GIT_COMMIT || process.env.GIT_SHA || 'dev';

export interface WorkerBeat { provider: string; daily_budget: string | null; version: string | null; current_job_id: string | null; last_seen_at: Date; age_seconds: number }
/** Ages come from the database clock, which also wrote the timestamps, so clock skew between hosts does not matter. */
export async function latestHeartbeat(db: Db): Promise<WorkerBeat | null> {
  const r = await sql<WorkerBeat>`
    select provider, daily_budget, version, current_job_id, last_seen_at,
           greatest(0, extract(epoch from clock_timestamp() - last_seen_at))::int as age_seconds
    from worker_heartbeats order by last_seen_at desc limit 1`.execute(db);
  return r.rows[0] ?? null;
}

const withTimeout = <T>(p: Promise<T>): Promise<T> => {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error('timed out')), CHECK_TIMEOUT_MS); })]).finally(() => clearTimeout(t));
};

/** Details are deliberately generic: this endpoint is public. */
export async function checkReadiness(db: Db, workerMode: WorkerMode): Promise<Readiness> {
  const skipped: Check = { status: 'error', detail: 'not checked: database unavailable' };
  const checks: Readiness['checks'] = { database: { status: 'ok' }, queues: skipped, worker: workerMode === 'simulated' ? { status: 'simulated' } : skipped };
  try {
    await withTimeout(sql`select 1`.execute(db));
    const [queues, beat] = await withTimeout(Promise.all([
      sql<{ queue_name: string }>`select queue_name from pgmq.meta`.execute(db),
      workerMode === 'heartbeat' ? latestHeartbeat(db) : null,
    ]));
    const present = new Set(queues.rows.map((q) => q.queue_name));
    const missing = REQUIRED_QUEUES.filter((q) => !present.has(q));
    checks.queues = missing.length ? { status: 'error', detail: `missing: ${missing.join(', ')}` } : { status: 'ok' };
    if (workerMode === 'heartbeat') {
      checks.worker = !beat ? { status: 'error', detail: 'no heartbeat yet' }
        : beat.age_seconds > HEARTBEAT_MAX_AGE_SECONDS ? { status: 'error', detail: `last heartbeat ${beat.age_seconds}s ago` } : { status: 'ok' };
    }
  } catch {
    if (checks.queues === skipped) checks.database = { status: 'error', detail: 'unreachable' };
  }
  const ok = Object.values(checks).every((c) => c.status !== 'error');
  return { status: ok ? 'ok' : 'degraded', version: appVersion(), checks };
}

export function healthRouter({ db, workerMode = 'heartbeat', readyLimit }: { db: Db; workerMode?: WorkerMode; /** Rate limit for the endpoint that queries the database. */ readyLimit?: RequestHandler }): Router {
  const router = Router();
  // Liveness: the process answers. Deliberately touches nothing else, so a database outage never causes a restart loop.
  router.get('/health', (_req, res) => void res.set('Cache-Control', 'no-store').json({ status: 'ok', version: appVersion() }));
  // Readiness: everything this process needs to do useful work.
  router.get('/ready', readyLimit ?? ((_req, _res, next) => next()), async (_req, res) => {
    const r = await checkReadiness(db, workerMode);
    res.set('Cache-Control', 'no-store').status(r.status === 'ok' ? 200 : 503).json(r);
  });
  return router;
}
