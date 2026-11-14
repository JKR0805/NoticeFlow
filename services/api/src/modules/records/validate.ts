import { z } from 'zod';

export const RECORD_TYPES = ['exam', 'class', 'assignment', 'task', 'opportunity', 'course', 'announcement', 'deadline'] as const;

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isRealDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; // rejects 2026-02-31
}

const isoDateTime = z.string().datetime({ offset: true });
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD').refine(isRealDate, 'not a real calendar date');
const text = (max: number) => z.string().trim().max(max);
// Only http(s): the UI renders this as a link, so javascript:/data: URLs must never be stored.
const httpUrl = z.string().max(2000).refine((u) => {
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
}, 'must be an http(s) URL');

/** Fields a user may edit. Everything else (source, status, version, evidence...) is server-controlled. */
export const editSchema = z
  .object({
    record_type: z.enum(RECORD_TYPES),
    title: text(300).min(1),
    description: text(5000).nullable(),
    subject_or_course: text(300).nullable(),
    organizer: text(300).nullable(),
    location: text(500).nullable(),
    url: httpUrl.nullable(),
    eligibility: text(2000).nullable(),
    instructions: z.array(text(500)).max(50),
    applies_to: z
      .object({
        branch: text(100).nullable().optional(),
        section: text(100).nullable().optional(),
        semester: z.number().int().min(1).max(20).nullable().optional(),
      })
      .strict(),
    start_at: isoDateTime.nullable(),
    start_date: isoDate.nullable(),
    end_at: isoDateTime.nullable(),
    end_date: isoDate.nullable(),
    due_at: isoDateTime.nullable(),
    due_date: isoDate.nullable(),
    is_all_day: z.boolean(),
    timezone: z.string().min(1).max(64).refine(isValidTimeZone, 'unknown IANA timezone'),
  })
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, 'no fields to change');

export type EditPatch = z.infer<typeof editSchema>;

const PAIRS = [
  ['start_at', 'start_date'],
  ['end_at', 'end_date'],
  ['due_at', 'due_date'],
] as const;

/**
 * Convenience: setting one form of a value clears the other ("exactly one form", plan §7), unless the
 * client sent both non-null, which is a contradiction we reject instead of silently resolving.
 */
export function normalizeForms(patch: EditPatch): { patch: EditPatch; error?: string } {
  const out: Record<string, unknown> = { ...patch };
  for (const [at, date] of PAIRS) {
    const setAt = patch[at] != null;
    const setDate = patch[date] != null;
    if (setAt && setDate) return { patch, error: `send either ${at} or ${date}, not both` };
    if (setAt) out[date] = null;
    if (setDate) out[at] = null;
  }
  return { patch: out as EditPatch };
}

type DateLike = string | Date | null | undefined;
export interface DateFields {
  start_at?: DateLike; start_date?: DateLike; end_at?: DateLike; end_date?: DateLike;
  due_at?: DateLike; due_date?: DateLike; is_all_day?: boolean | null;
}

const ms = (v: DateLike) => (v == null ? null : new Date(v).getTime());
const day = (v: DateLike) => (v == null ? null : (typeof v === 'string' ? v : v.toISOString()).slice(0, 10));

/** Mirrors the notice_records CHECK constraints so the user gets a clear message instead of a DB error. */
export function validateDateFields(r: DateFields): string | null {
  for (const [at, date] of PAIRS) {
    if (r[at] != null && r[date] != null) return `${at} and ${date} cannot both be set`;
  }
  if (r.is_all_day && (r.start_at != null || r.end_at != null || r.due_at != null)) {
    return 'an all-day record uses dates, not times';
  }
  const s = ms(r.start_at), e = ms(r.end_at);
  if (s != null && e != null && e < s) return 'end must not be before start';
  const sd = day(r.start_date), ed = day(r.end_date);
  if (sd != null && ed != null && ed < sd) return 'end date must not be before start date';
  return null;
}
