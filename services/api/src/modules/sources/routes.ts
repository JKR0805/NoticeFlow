import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { JOB_COLUMNS, toJobView } from '../../queue/jobs.js';
import { matchesProfile } from '../records/profileMatch.js';
import { RECORD_COLUMNS } from '../records/service.js';

export function sourcesRouter({ db }: { db: Db }): Router {
  const router = Router();

  // GET /api/sources — latest first, scoped to the signed-in user.
  router.get('/', async (_req, res) => {
    const userId = res.locals.userId as string;
    const sources = await db
      .selectFrom('source_items')
      .select(['id', 'source_type', 'sender', 'subject', 'status', 'status_detail', 'received_at', 'created_at'])
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .limit(100)
      .execute();

    const ids = sources.map((s) => s.id as string);
    const jobs = ids.length
      ? await db
          .selectFrom('processing_jobs')
          .select([...JOB_COLUMNS])
          .where('user_id', '=', userId)
          .where('source_id', 'in', ids)
          .where('record_id', 'is', null) // Calendar syncs belong to a record, not to the notice's own progress
          .orderBy('created_at', 'desc')
          .execute()
      : [];

    const latestJob = new Map<string, (typeof jobs)[number]>();
    for (const j of jobs) if (!latestJob.has(j.source_id as string)) latestJob.set(j.source_id as string, j);

    // How many records each source has in each state, so the inbox can show "3 to review".
    const counts = ids.length
      ? await db
          .selectFrom('notice_records')
          .select(['source_id', 'status'])
          .select((eb) => eb.fn.countAll().as('n'))
          .where('user_id', '=', userId)
          .where('source_id', 'in', ids)
          .groupBy(['source_id', 'status'])
          .execute()
      : [];
    const recordCounts = new Map<string, Record<string, number>>();
    for (const c of counts) {
      const m = recordCounts.get(c.source_id as string) ?? {};
      m[c.status as string] = Number(c.n);
      recordCounts.set(c.source_id as string, m);
    }

    res.json({
      sources: sources.map((s) => ({ ...s, job: latestJob.has(s.id as string) ? toJobView(latestJob.get(s.id as string)!) : null, records: recordCounts.get(s.id as string) ?? {} })),
    });
  });

  // GET /api/sources/:id — everything the review screen needs in one call
  router.get('/:id', async (req, res) => {
    const userId = res.locals.userId as string;
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: 'invalid source id' });

    const source = await db
      .selectFrom('source_items')
      .select(['id', 'source_type', 'sender', 'subject', 'status', 'status_detail', 'received_at', 'created_at'])
      .where('id', '=', id.data)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (!source) return void res.status(404).json({ error: 'source not found' });

    const attachments = await db
      .selectFrom('attachments')
      .select(['id', 'original_filename', 'mime_type', 'file_size', 'page_count'])
      .where('source_id', '=', id.data)
      .where('user_id', '=', userId)
      .orderBy('created_at')
      .execute();
    const records = await db
      .selectFrom('notice_records')
      .select([...RECORD_COLUMNS])
      .where('source_id', '=', id.data)
      .where('user_id', '=', userId)
      .orderBy('start_at')
      .orderBy('due_at')
      .orderBy('created_at')
      .execute();
    const recordIds = records.map((r) => r.id as string);
    const evidence = recordIds.length
      ? await db
          .selectFrom('notice_evidence')
          .select(['record_id', 'field_name', 'attachment_id', 'page', 'table_row', 'table_col', 'quoted_text'])
          .where('user_id', '=', userId)
          .where('record_id', 'in', recordIds)
          .execute()
      : [];
    const byRecord = new Map<string, typeof evidence>();
    for (const e of evidence) byRecord.set(e.record_id as string, [...(byRecord.get(e.record_id as string) ?? []), e]);

    const links = recordIds.length
      ? await db
          .selectFrom('calendar_links')
          .select(['record_id', 'sync_status', 'last_error', 'last_synced_version', 'current_job_id'])
          .where('user_id', '=', userId)
          .where('record_id', 'in', recordIds)
          .execute()
      : [];
    const jobRows = await db.selectFrom('processing_jobs').select([...JOB_COLUMNS]).where('user_id', '=', userId).where('source_id', '=', id.data).orderBy('created_at', 'desc').execute();
    const jobOf = new Map(jobRows.map((j) => [j.id as string, toJobView(j)]));
    const sourceJob = jobRows.find((j) => j.record_id === null);
    const linkOf = new Map(links.map(({ current_job_id, ...l }) => [l.record_id as string, { ...l, job: jobOf.get(current_job_id as string) ?? null }]));

    // "Matches my profile" is computed NOW from the current profile (not frozen at extraction time), so
    // editing the profile or improving the matcher takes effect on existing records immediately.
    const profile = await db.selectFrom('profiles').select(['branch', 'section', 'semester']).where('user_id', '=', userId).executeTakeFirst();

    res.json({
      source: { ...source, job: sourceJob ? toJobView(sourceJob) : null },
      attachments,
      records: records.map((r) => ({
        ...r,
        preselected: matchesProfile(r.applies_to as never, profile as never),
        evidence: byRecord.get(r.id as string) ?? [],
        calendar: linkOf.get(r.id as string) ?? null,
      })),
    });
  });

  return router;
}
