import { Router, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import type { QueueName } from '../../queue/client.js';
import { HttpError } from '../records/service.js';
import { requestCalendarCreate, requestCalendarUpdate, resolveCalendarConflict } from './service.js';

const uuid = z.string().uuid();
const createBody = z.object({ record_ids: z.array(uuid).min(1).max(100) });
const updateBody = z.object({ record_id: uuid });
const resolveBody = z.object({ record_id: uuid, resolution: z.enum(['overwrite_google', 'keep_google']) });

function fail(res: Response, err: unknown) {
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
  throw err;
}

/**
 * Each route here IS the user's explicit Calendar approval. They only queue work; the actual Google
 * calls happen in the calendar_actions consumer.
 */
export function calendarRouter({ db, queue }: { db: Db; queue?: QueueName }): Router {
  const router = Router();

  router.post('/create', async (req, res) => {
    const body = createBody.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues[0]?.message ?? 'invalid body' });
    try {
      res.json(await requestCalendarCreate(db, res.locals.userId as string, body.data.record_ids, { queue }));
    } catch (e) { fail(res, e); }
  });

  router.post('/update', async (req, res) => {
    const body = updateBody.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues[0]?.message ?? 'invalid body' });
    try {
      res.json(await requestCalendarUpdate(db, res.locals.userId as string, body.data.record_id, { queue }));
    } catch (e) { fail(res, e); }
  });

  router.post('/resolve', async (req, res) => {
    const body = resolveBody.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues[0]?.message ?? 'invalid body' });
    try {
      await resolveCalendarConflict(db, res.locals.userId as string, body.data.record_id, body.data.resolution, { queue });
      res.json({ queued: true });
    } catch (e) { fail(res, e); }
  });

  return router;
}
