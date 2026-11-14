import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/client.js';

/** Trim; an empty string means "not set". */
const optText = (max: number) =>
  z.string().max(max).nullable().optional().transform((v) => (v == null || v.trim() === '' ? null : v.trim()));
const optInt = (min: number, max: number) => z.number().int().min(min).max(max).nullable().optional().transform((v) => v ?? null);

/**
 * The student profile: only fields that actually do something today. Branch, section and semester decide
 * which rows of a notice are pre-selected for you (e.g. only the CSE rows of a multi-branch timetable).
 */
const profileBody = z
  .object({
    institution: optText(200),
    department: optText(200),
    branch: optText(100),
    section: optText(100),
    year: optInt(1, 10),
    semester: optInt(1, 20),
  })
  .strict();

const COLUMNS = ['institution', 'department', 'branch', 'section', 'year', 'semester'] as const;

export function profileRouter({ db }: { db: Db }): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    const userId = res.locals.userId as string;
    const row = await db.selectFrom('profiles').select([...COLUMNS]).where('user_id', '=', userId).executeTakeFirst();
    res.json({ profile: row ?? { institution: null, department: null, branch: null, section: null, year: null, semester: null } });
  });

  // PUT replaces the whole profile: anything not sent becomes "not set".
  router.put('/', async (req, res) => {
    const userId = res.locals.userId as string;
    const body = profileBody.safeParse(req.body);
    if (!body.success) {
      const issue = body.error.issues[0];
      return void res.status(400).json({ error: `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}` });
    }
    const values = body.data; // every key is always present: the schema turns "missing" and "empty" into null
    await db
      .insertInto('profiles')
      .values({ user_id: userId, ...values })
      .onConflict((oc) => oc.column('user_id').doUpdateSet(values))
      .execute();
    res.json({ profile: values });
  });

  return router;
}
