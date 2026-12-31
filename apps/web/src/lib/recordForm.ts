import type { JobView } from './jobs';
import { isoToLocalInput, localInputToIso } from './time';

export const RECORD_TYPES = ['exam', 'class', 'assignment', 'task', 'opportunity', 'course', 'announcement', 'deadline'] as const;
export type RecordType = (typeof RECORD_TYPES)[number];
/** Types whose date is a deadline (the due_ fields) rather than an event (the start_ and end_ fields). Mirrors the worker. */
export const DUE_TYPES: ReadonlySet<string> = new Set(['assignment', 'task', 'deadline']);

export interface Evidence {
  field_name: string; attachment_id: string | null; page: number | null; table_row: number | null; table_col: number | null; quoted_text: string | null;
}
export interface RecordWarning { code: string; message?: string | null; field_name?: string | null }
export interface RecordRow {
  id: string; source_id: string; record_type: RecordType; title: string; description: string | null; subject_or_course: string | null;
  organizer: string | null; applies_to: { branch?: string | null; section?: string | null; semester?: number | null } | null;
  start_at: string | null; start_date: string | null; end_at: string | null; end_date: string | null; due_at: string | null; due_date: string | null;
  is_all_day: boolean; timezone: string; raw_date_text: string | null; location: string | null; url: string | null; eligibility: string | null;
  instructions: string[]; preselected: boolean; warnings: RecordWarning[]; status: 'draft' | 'approved' | 'rejected' | 'superseded';
  version: number; created_at: string; updated_at: string; evidence?: Evidence[];
  calendar?: CalendarLink | null;
}
export interface CalendarLink { sync_status: 'pending' | 'synced' | 'failed' | 'conflict'; last_error: string | null; last_synced_version: number | null; job?: JobView | null }

/** Does this record have the date its type needs? (deadlines use due_*, everything else start_*). Mirrors the API. */
export function hasCalendarDate(r: Pick<RecordRow, 'record_type' | 'start_at' | 'start_date' | 'due_at' | 'due_date'>): boolean {
  return DUE_TYPES.has(r.record_type) ? !!(r.due_at || r.due_date) : !!(r.start_at || r.start_date);
}

/** What the user edits. Date fields hold "YYYY-MM-DD" (date-only) or "YYYY-MM-DDTHH:mm" (wall time in the record's zone). */
export interface FormState {
  record_type: RecordType; title: string; subject_or_course: string; location: string;
  branch: string; section: string; semester: string;
  allDay: boolean;   // events: whole-day (dates) vs timed
  dueTimed: boolean; // deadlines: date + time vs date only
  start: string; end: string; due: string;
}

export function formFromRecord(r: RecordRow): FormState {
  const tz = r.timezone;
  const allDay = r.is_all_day || (!r.start_at && !!r.start_date);
  return {
    record_type: r.record_type, title: r.title, subject_or_course: r.subject_or_course ?? '', location: r.location ?? '',
    branch: r.applies_to?.branch ?? '', section: r.applies_to?.section ?? '', semester: r.applies_to?.semester != null ? String(r.applies_to.semester) : '',
    allDay,
    dueTimed: !!r.due_at,
    start: allDay ? r.start_date ?? '' : isoToLocalInput(r.start_at, tz),
    end: allDay ? r.end_date ?? '' : isoToLocalInput(r.end_at, tz),
    due: r.due_at ? isoToLocalInput(r.due_at, tz) : r.due_date ?? '',
  };
}

const sameInstant = (a: string | null, b: string | null) => (a == null || b == null ? a === b : new Date(a).getTime() === new Date(b).getTime());
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const nullIfEmpty = (s: string) => (s.trim() === '' ? null : s.trim());

/** When the user changes the type between "event" and "deadline", carry the date across instead of losing it. */
export function remapKind(form: FormState, next: RecordType): FormState {
  const wasDue = DUE_TYPES.has(form.record_type);
  const willBeDue = DUE_TYPES.has(next);
  if (wasDue === willBeDue) return { ...form, record_type: next };
  if (willBeDue) {
    const timed = !form.allDay && form.start.includes('T');
    return { ...form, record_type: next, dueTimed: timed, due: form.due || form.start };
  }
  const timed = form.dueTimed && form.due.includes('T');
  return { ...form, record_type: next, allDay: !timed, start: form.start || form.due, end: form.end };
}

export interface PatchResult { patch: Record<string, unknown>; error?: string }

/** The minimal PATCH body to turn `record` into what the form says. Empty patch = nothing changed. */
export function buildPatch(record: RecordRow, form: FormState): PatchResult {
  const patch: Record<string, unknown> = {};
  const tz = record.timezone;

  if (form.record_type !== record.record_type) patch.record_type = form.record_type;
  const title = form.title.trim();
  if (!title) return { patch, error: 'Title cannot be empty.' };
  if (title !== record.title) patch.title = title;
  const subject = nullIfEmpty(form.subject_or_course);
  if (subject !== (record.subject_or_course ?? null)) patch.subject_or_course = subject;
  const location = nullIfEmpty(form.location);
  if (location !== (record.location ?? null)) patch.location = location;

  // applies_to: send the whole object when any part changed.
  const branch = nullIfEmpty(form.branch);
  const section = nullIfEmpty(form.section);
  let semester: number | null = null;
  if (form.semester.trim() !== '') {
    semester = Number(form.semester);
    if (!Number.isInteger(semester) || semester < 1 || semester > 20) return { patch, error: 'Semester must be a whole number from 1 to 20.' };
  }
  const cur = record.applies_to ?? {};
  if (branch !== (cur.branch ?? null) || section !== (cur.section ?? null) || semester !== (cur.semester ?? null)) {
    patch.applies_to = { branch, section, semester };
  }

  const set = (key: keyof RecordRow, value: unknown, isTimestamp = false) => {
    const current = record[key] as unknown;
    const equal = isTimestamp ? sameInstant(value as string | null, (current as string | null) ?? null) : value === (current ?? null);
    if (!equal) patch[key] = value;
  };

  if (DUE_TYPES.has(form.record_type)) {
    // A deadline: due_at (date+time) or due_date (date only). Event fields must be cleared.
    if (form.dueTimed) {
      const iso = form.due ? localInputToIso(form.due, tz) : null;
      if (form.due && !iso) return { patch, error: 'Enter the deadline as a valid date and time.' };
      set('due_at', iso, true);
      set('due_date', null);
    } else {
      const d = nullIfEmpty(form.due.slice(0, 10));
      if (d && !DATE_RE.test(d)) return { patch, error: 'Enter the deadline as a valid date.' };
      set('due_date', d);
      set('due_at', null, true);
    }
    set('start_at', null, true); set('start_date', null); set('end_at', null, true); set('end_date', null);
    set('is_all_day', false);
  } else {
    if (form.allDay) {
      const s = nullIfEmpty(form.start.slice(0, 10));
      const e = nullIfEmpty(form.end.slice(0, 10));
      if ((s && !DATE_RE.test(s)) || (e && !DATE_RE.test(e))) return { patch, error: 'Enter valid dates.' };
      if (s && e && e < s) return { patch, error: 'The end date cannot be before the start date.' };
      set('start_date', s); set('end_date', e);
      set('start_at', null, true); set('end_at', null, true);
    } else {
      const s = form.start ? localInputToIso(form.start, tz) : null;
      const e = form.end ? localInputToIso(form.end, tz) : null;
      if ((form.start && !s) || (form.end && !e)) return { patch, error: 'Enter valid dates and times.' };
      if (s && e && new Date(e) < new Date(s)) return { patch, error: 'The end cannot be before the start.' };
      set('start_at', s, true); set('end_at', e, true);
      set('start_date', null); set('end_date', null);
    }
    set('is_all_day', form.allDay);
    set('due_at', null, true); set('due_date', null);
  }
  return { patch };
}
