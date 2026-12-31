import { Router } from 'express';
import { sql } from 'kysely';
import type { Db } from '../../db/client.js';
import { jobStatus, type JobStatus } from '../../queue/jobs.js';
import { HEARTBEAT_MAX_AGE_SECONDS, REQUIRED_QUEUES, appVersion, latestHeartbeat, type WorkerMode } from './health.js';

export interface QueueDepth { queue: string; pending: number; in_flight: number; scheduled: number; archived: number; oldest_pending_age_seconds: number | null }

/**
 * pending: ready to be picked up. in_flight: picked up at least once and hidden (being processed, or waiting out a
 * backoff: PGMQ does not tell these apart). scheduled: sent with a delay and never read yet (a quota wait).
 */
async function queueDepth(db: Db, queue: string): Promise<QueueDepth> {
  const q = sql.table(`pgmq.q_${queue}`);
  const a = sql.table(`pgmq.a_${queue}`);
  const r = await sql<Record<string, string | null>>`
    select count(*) filter (where vt <= clock_timestamp()) as pending,
           count(*) filter (where vt > clock_timestamp() and read_ct > 0) as in_flight,
           count(*) filter (where vt > clock_timestamp() and read_ct = 0) as scheduled,
           (select count(*) from ${a}) as archived,
           -- null when nothing waits; never negative if the clock steps back
           abs(extract(epoch from clock_timestamp() - min(enqueued_at) filter (where vt <= clock_timestamp())))::int as oldest
    from ${q}`.execute(db);
  const row = r.rows[0]!;
  return {
    queue, pending: Number(row.pending), in_flight: Number(row.in_flight), scheduled: Number(row.scheduled), archived: Number(row.archived),
    oldest_pending_age_seconds: row.oldest === null ? null : Number(row.oldest),
  };
}

export function opsRouter({ db, workerMode = 'heartbeat' }: { db: Db; workerMode?: WorkerMode }): Router {
  const router = Router();

  // GET /api/ops/status — queues, worker, and today's AI spend (UTC day, like the provider's free allowance)
  router.get('/status', async (_req, res) => {
    const userId = res.locals.userId as string;
    const [queues, beat, spend, jobRows] = await Promise.all([
      Promise.all(REQUIRED_QUEUES.map((q) => queueDepth(db, q))),
      workerMode === 'heartbeat' ? latestHeartbeat(db) : null,
      sql<Record<string, string>>`
        select coalesce(sum(neurons), 0) as neurons, coalesce(sum(requests), 0) as requests,
               count(*) filter (where error_type is not null) as failed_attempts,
               count(*) filter (where model ilike '%whisper%') as voice_jobs
        from model_usage
        where user_id = ${userId}::uuid and provider <> 'stub'
          and created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc')`.execute(db),
      sql<{ status: string; retrying: boolean; n: string }>`
        select status::text as status, next_retry_at is not null as retrying, count(*) as n
        from processing_jobs where user_id = ${userId}::uuid group by 1, 2`.execute(db),
    ]);

    const jobs: Record<JobStatus, number> = { queued: 0, processing: 0, succeeded: 0, retrying: 0, failed_archived: 0 };
    for (const r of jobRows.rows) jobs[jobStatus({ status: r.status, next_retry_at: r.retrying || null })] += Number(r.n);

    const used = Number(spend.rows[0]!.neurons);
    const budget = beat?.daily_budget != null ? Number(beat.daily_budget) : null;
    res.json({
      version: appVersion(),
      queues,
      jobs,
      worker: workerMode === 'simulated'
        ? { status: 'simulated', last_seen_at: null, age_seconds: null, provider: 'demo', version: null, busy: false }
        : { status: beat && beat.age_seconds <= HEARTBEAT_MAX_AGE_SECONDS ? 'online' : 'offline', last_seen_at: beat?.last_seen_at ?? null, age_seconds: beat?.age_seconds ?? null, provider: beat?.provider ?? null, version: beat?.version ?? null, busy: !!beat?.current_job_id },
      spend: {
        unit: 'neurons', used_today: Math.round(used * 10) / 10, daily_budget: budget, remaining: budget === null ? null : Math.max(0, Math.round((budget - used) * 10) / 10),
        requests_today: Number(spend.rows[0]!.requests), failed_attempts_today: Number(spend.rows[0]!.failed_attempts), voice_jobs_today: Number(spend.rows[0]!.voice_jobs),
      },
    });
  });

  return router;
}
