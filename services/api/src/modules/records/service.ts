import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/client.js';
import { normalizeForms, validateDateFields, type EditPatch } from './validate.js';

/**
 * Record decisions and edits (plan §14).
 *
 * INVARIANT (CLAUDE.md #1, #2): nothing here talks to Calendar or any external service. Approving a
 * record only changes its status and writes an audit row; Calendar sync is a separate, later approval.
 * Every query is scoped by user_id (Node bypasses RLS).
 */

export const RECORD_COLUMNS = [
  'id', 'source_id', 'record_type', 'title', 'description', 'subject_or_course', 'organizer', 'applies_to',
  'start_at', 'start_date', 'end_at', 'end_date', 'due_at', 'due_date', 'is_all_day', 'timezone', 'raw_date_text',
  'location', 'url', 'eligibility', 'instructions', 'preselected', 'warnings', 'status', 'version',
  'created_at', 'updated_at',
] as const;

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type Decision = 'approve' | 'reject';
const TARGET: Record<Decision, { status: 'approved' | 'rejected'; action: 'approve_record' | 'reject_record' }> = {
  approve: { status: 'approved', action: 'approve_record' },
  reject: { status: 'rejected', action: 'reject_record' },
};

export interface DecideResult {
  updated: string[];
  skipped: { id: string; reason: string }[];
}

/**
 * Approve or reject DRAFT records. Atomic: status change + audit row per record, all or nothing.
 * Records that are not the caller's, do not exist, or are no longer drafts are reported in `skipped`
 * (never silently changed), so a stale screen cannot overwrite a newer decision.
 */
export async function decideRecords(db: Db, userId: string, ids: string[], decision: Decision, note?: string): Promise<DecideResult> {
  const unique = [...new Set(ids)];
  const { status, action } = TARGET[decision];
  return db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom('notice_records')
      .select(['id', 'status'])
      .where('user_id', '=', userId)
      .where('id', 'in', unique)
      .forUpdate()
      .execute();
    const byId = new Map(rows.map((r) => [r.id as string, r.status as string]));

    const updated: string[] = [];
    const skipped: DecideResult['skipped'] = [];
    for (const id of unique) {
      const current = byId.get(id);
      if (current === undefined) skipped.push({ id, reason: 'not found' });
      else if (current !== 'draft') skipped.push({ id, reason: `already ${current}` });
      else updated.push(id);
    }
    if (updated.length > 0) {
      await trx.updateTable('notice_records').set({ status }).where('user_id', '=', userId).where('id', 'in', updated).execute();
      await trx
        .insertInto('approvals')
        .values(updated.map((id) => ({ id: randomUUID(), user_id: userId, record_id: id, action, note: note ?? null })))
        .execute();
    }
    return { updated, skipped };
  });
}

const EDITABLE_STATUSES = new Set(['draft', 'approved']);
const JSON_FIELDS = new Set(['applies_to', 'instructions']);

const plain = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : v);
const same = (a: unknown, b: unknown) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));

/**
 * Edit a record. The merged result is validated against the same date rules as the DB constraints.
 * Editing an APPROVED record bumps `version` so a later Calendar sync can tell it changed.
 * Returns the updated row and the field-level diff, which is also written to action_logs.
 */
export async function editRecord(db: Db, userId: string, id: string, rawPatch: EditPatch) {
  const normalized = normalizeForms(rawPatch);
  if (normalized.error) throw new HttpError(400, normalized.error);
  const patch = normalized.patch as Record<string, unknown>;

  return db.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom('notice_records')
      .select([...RECORD_COLUMNS])
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw new HttpError(404, 'record not found');
    if (!EDITABLE_STATUSES.has(current.status as string)) {
      throw new HttpError(409, `a ${current.status} record cannot be edited`);
    }

    const merged = { ...current, ...patch };
    const dateError = validateDateFields(merged);
    if (dateError) throw new HttpError(400, dateError);

    const diff: Record<string, { old: unknown; new: unknown }> = {};
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (same((current as Record<string, unknown>)[key], value)) continue;
      diff[key] = { old: plain((current as Record<string, unknown>)[key]), new: value };
      changes[key] = JSON_FIELDS.has(key) ? JSON.stringify(value) : value;
    }
    if (Object.keys(changes).length === 0) return { record: current, diff, changed: false };

    if (current.status === 'approved') changes.version = Number(current.version) + 1;
    await trx.updateTable('notice_records').set(changes).where('id', '=', id).where('user_id', '=', userId).execute();
    await trx
      .insertInto('action_logs')
      .values({
        id: randomUUID(), user_id: userId, action: 'edit_record', target_type: 'notice_record', target_id: id,
        status: 'ok', request: JSON.stringify({ diff }),
      })
      .execute();

    const record = await trx
      .selectFrom('notice_records')
      .select([...RECORD_COLUMNS])
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .executeTakeFirstOrThrow();
    return { record, diff, changed: true };
  });
}
