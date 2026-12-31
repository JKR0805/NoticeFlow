import { Router, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { logger } from '../../logger.js';
import { HttpError } from '../records/service.js';
import { getJob, listFailedJobs, retryJob, type RetryOptions } from './service.js';

const uuid = z.string().uuid();

function fail(res: Response, err: unknown) {
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
  throw err;
}

export function jobsRouter({ db, retry }: { db: Db; retry?: RetryOptions }): Router {
  const router = Router();

  // GET /api/jobs/failed — everything that stopped and needs a decision, newest first
  router.get('/failed', async (_req, res) => {
    res.json({ jobs: await listFailedJobs(db, res.locals.userId as string) });
  });

  // GET /api/jobs/:jobId — current state plus every time it was dead-lettered
  router.get('/:jobId', async (req, res) => {
    const id = uuid.safeParse(req.params.jobId);
    if (!id.success) return void res.status(400).json({ error: 'invalid job id' });
    try {
      res.json(await getJob(db, res.locals.userId as string, id.data));
    } catch (e) { fail(res, e); }
  });

  // POST /api/jobs/:jobId/retry — 202 when re-queued, 409 unless the job is in a failed state
  router.post('/:jobId/retry', async (req, res) => {
    const id = uuid.safeParse(req.params.jobId);
    if (!id.success) return void res.status(400).json({ error: 'invalid job id' });
    try {
      const job = await retryJob(db, res.locals.userId as string, id.data, retry);
      logger.info({ job_id: job.id, notice_id: job.source_id, outcome: 'queued' }, 'manual retry');
      res.status(202).json({ job });
    } catch (e) { fail(res, e); }
  });

  return router;
}
