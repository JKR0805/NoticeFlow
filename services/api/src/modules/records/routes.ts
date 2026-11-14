import { Router, type Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { RECORD_COLUMNS, HttpError, decideRecords, editRecord } from './service.js';
import { editSchema } from './validate.js';

const uuid = z.string().uuid();
const decideBody = z.object({
  ids: z.array(uuid).min(1).max(200),
  action: z.enum(['approve', 'reject']),
  note: z.string().trim().max(1000).optional(),
});
const listQuery = z.object({
  status: z.enum(['draft', 'approved', 'rejected', 'superseded']).optional(),
  source_id: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

function fail(res: Response, err: unknown) {
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
  // 23514 = check_violation: a date rule the DB enforces that validation did not anticipate.
  if (typeof err === 'object' && err && (err as { code?: string }).code === '23514') {
    return void res.status(400).json({ error: 'the record violates a date rule' });
  }
  throw err; // anything else is a real fault: let the global handler log it and return 500
}

export function recordsRouter({ db }: { db: Db }): Router {
  const router = Router();

  // GET /api/records?status=draft&source_id=...
  router.get('/', async (req, res) => {
    const userId = res.locals.userId as string;
    const q = listQuery.safeParse(req.query);
    if (!q.success) return void res.status(400).json({ error: q.error.issues[0]?.message ?? 'invalid query' });
    let query = db.selectFrom('notice_records').select([...RECORD_COLUMNS]).where('user_id', '=', userId);
    if (q.data.status) query = query.where('status', '=', q.data.status);
    if (q.data.source_id) query = query.where('source_id', '=', q.data.source_id);
    const records = await query.orderBy('created_at', 'desc').limit(q.data.limit).execute();
    res.json({ records });
  });

  // POST /api/records/decide  { ids, action: approve|reject, note? }  (bulk; atomic)
  router.post('/decide', async (req, res) => {
    const userId = res.locals.userId as string;
    const body = decideBody.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues[0]?.message ?? 'invalid body' });
    try {
      res.json(await decideRecords(db, userId, body.data.ids, body.data.action, body.data.note));
    } catch (err) {
      fail(res, err);
    }
  });

  // PATCH /api/records/:id  (partial edit)
  router.patch('/:id', async (req, res) => {
    const userId = res.locals.userId as string;
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: 'invalid record id' });
    const body = editSchema.safeParse(req.body);
    if (!body.success) {
      const issue = body.error.issues[0];
      return void res.status(400).json({ error: `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}` });
    }
    try {
      const { record, diff, changed } = await editRecord(db, userId, id.data, body.data);
      res.json({ record, diff, changed });
    } catch (err) {
      fail(res, err);
    }
  });

  // GET /api/records/:id/history — decisions and edits, newest first
  router.get('/:id/history', async (req, res) => {
    const userId = res.locals.userId as string;
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: 'invalid record id' });
    const owned = await db.selectFrom('notice_records').select('id').where('id', '=', id.data).where('user_id', '=', userId).executeTakeFirst();
    if (!owned) return void res.status(404).json({ error: 'record not found' });
    // Timestamps are read as TEXT (microsecond precision, always in UTC) because a JS Date only has
    // milliseconds: two entries inside the same millisecond would otherwise order unpredictably.
    const decisions = await db
      .selectFrom('approvals')
      .select(['action', 'note', sql<string>`to_char(decided_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('at')])
      .where('user_id', '=', userId)
      .where('record_id', '=', id.data)
      .execute();
    const edits = await db
      .selectFrom('action_logs')
      .select(['action', 'request', sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('at')])
      .where('user_id', '=', userId)
      .where('target_id', '=', id.data)
      .where('action', '=', 'edit_record')
      .execute();
    const history = [
      ...decisions.map((d) => ({ kind: 'decision', action: d.action, note: d.note, at: d.at })),
      ...edits.map((e) => ({ kind: 'edit', action: e.action, diff: (e.request as { diff?: unknown } | null)?.diff ?? null, at: e.at })),
    ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)); // same fixed-width UTC format: string order = time order
    res.json({ history });
  });

  return router;
}
