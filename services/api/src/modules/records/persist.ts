import { randomUUID } from 'node:crypto';
import type { Transaction } from 'kysely';
import type { ExtractionResultMessage } from '@noticeflow/schemas/generated/extraction-result';
import { matchesProfile } from './profileMatch.js';

export type DraftRecord = ExtractionResultMessage['records'][number];

interface Ctx {
  userId: string;
  sourceId: string;
  extractionRunId: string | null;
}

/**
 * Insert extraction output as DRAFT records plus field-level evidence. Called inside the same
 * transaction that marks the job done and removes the queue message, so a crash cannot leave a
 * half-persisted result. Extraction never creates anything but drafts (CLAUDE.md invariant 1).
 *
 * Returns the number of records inserted (0 if this run was already persisted).
 */
export async function insertDraftRecords(trx: Transaction<any>, ctx: Ctx, records: DraftRecord[]): Promise<number> {
  if (records.length === 0) return 0;

  // A re-delivered or re-run result for the same extraction run must not create duplicates.
  if (ctx.extractionRunId) {
    const existing = await trx
      .selectFrom('notice_records')
      .select('id')
      .where('user_id', '=', ctx.userId)
      .where('extraction_run_id', '=', ctx.extractionRunId)
      .limit(1)
      .executeTakeFirst();
    if (existing) return 0;
  }

  const profile = await trx
    .selectFrom('profiles')
    .select(['branch', 'section', 'semester'])
    .where('user_id', '=', ctx.userId)
    .executeTakeFirst();

  // Evidence may only point at attachments of THIS source; ignore ids the model made up.
  const attachmentRows = await trx
    .selectFrom('attachments')
    .select('id')
    .where('user_id', '=', ctx.userId)
    .where('source_id', '=', ctx.sourceId)
    .execute();
  const validAttachments = new Set(attachmentRows.map((a) => a.id as string));

  for (const r of records) {
    const recordId = randomUUID();
    await trx
      .insertInto('notice_records')
      .values({
        id: recordId,
        user_id: ctx.userId,
        source_id: ctx.sourceId,
        extraction_run_id: ctx.extractionRunId,
        record_type: r.record_type,
        title: r.title,
        description: r.description ?? null,
        subject_or_course: r.subject_or_course ?? null,
        organizer: r.organizer ?? null,
        applies_to: JSON.stringify(r.applies_to ?? {}),
        start_at: r.start_at ?? null,
        start_date: r.start_date ?? null,
        end_at: r.end_at ?? null,
        end_date: r.end_date ?? null,
        due_at: r.due_at ?? null,
        due_date: r.due_date ?? null,
        is_all_day: r.is_all_day,
        timezone: r.timezone,
        raw_date_text: r.raw_date_text ?? null,
        location: r.location ?? null,
        url: r.url ?? null,
        eligibility: r.eligibility ?? null,
        instructions: JSON.stringify(r.instructions ?? []),
        preselected: matchesProfile(r.applies_to, profile),
        warnings: JSON.stringify(r.warnings),
        status: 'draft',
      })
      .execute();

    for (const e of r.evidence) {
      await trx
        .insertInto('notice_evidence')
        .values({
          record_id: recordId,
          user_id: ctx.userId,
          field_name: e.field_name,
          attachment_id: e.attachment_id && validAttachments.has(e.attachment_id) ? e.attachment_id : null,
          page: e.page ?? null,
          table_row: e.table_row ?? null,
          table_col: e.table_col ?? null,
          bbox: e.bbox ? JSON.stringify(e.bbox) : null,
          quoted_text: e.quoted_text ?? null,
          email_header: e.email_header ?? null,
        })
        .execute();
    }
  }
  return records.length;
}
