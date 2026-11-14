/**
 * Record -> Google Calendar event (plan §15). Pure and deterministic: the same record always maps to
 * the same event id and body, which is what makes retries safe.
 */

const DUE_TYPES = new Set(['assignment', 'task', 'deadline']);
const B32HEX = '0123456789abcdefghijklmnopqrstuv';

/** Google event ids: 5-1024 chars from base32hex (lowercase a-v, 0-9). 16 UUID bytes -> 26 chars. */
export function eventIdForRecord(recordId: string): string {
  const hex = recordId.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('record id is not a UUID');
  const bytes = Buffer.from(hex, 'hex');
  let bits = 0, acc = 0, out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32HEX[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32HEX[(acc << (5 - bits)) & 31];
  return out;
}

export class NoDateError extends Error {
  constructor() {
    super('This record has no date, so it cannot be added to the calendar.');
  }
}

type DateLike = string | Date | null | undefined;
export interface EventRecord {
  id: string; record_type: string; title: string; description?: string | null; subject_or_course?: string | null;
  location?: string | null; instructions?: unknown; timezone: string; version: number;
  start_at?: DateLike; start_date?: DateLike; end_at?: DateLike; end_date?: DateLike;
  due_at?: DateLike; due_date?: DateLike; is_all_day?: boolean | null;
}

export interface GoogleEventBody {
  id?: string;
  summary: string;
  description: string;
  location?: string;
  start: { date?: string; dateTime?: string; timeZone?: string };
  end: { date?: string; dateTime?: string; timeZone?: string };
  extendedProperties: { private: { noticeflowRecordId: string; noticeflowVersion: string } };
}

// A timed event needs an end. When the notice gives none we must pick a display length; it is stated in the description.
const DEFAULT_EVENT_MINUTES = 60;
const DEADLINE_MINUTES = 30;

const iso = (v: DateLike): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const day = (v: DateLike): string | null => (v == null ? null : typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10));

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function isDeadlineType(recordType: string): boolean {
  return DUE_TYPES.has(recordType);
}

export function buildEvent(r: EventRecord): GoogleEventBody {
  const deadline = isDeadlineType(r.record_type);
  const startAt = iso(deadline ? r.due_at : r.start_at);
  const startDate = day(deadline ? r.due_date : r.start_date);
  const endAt = deadline ? null : iso(r.end_at);
  const endDate = deadline ? null : day(r.end_date);
  const notes: string[] = [];

  let start: GoogleEventBody['start'];
  let end: GoogleEventBody['end'];
  if (startAt && !r.is_all_day) {
    // Timed. Google interprets dateTime with its own offset; timeZone only controls how it is displayed.
    start = { dateTime: startAt, timeZone: r.timezone };
    if (endAt) {
      end = { dateTime: endAt, timeZone: r.timezone };
    } else {
      const minutes = deadline ? DEADLINE_MINUTES : DEFAULT_EVENT_MINUTES;
      end = { dateTime: new Date(new Date(startAt).getTime() + minutes * 60_000).toISOString(), timeZone: r.timezone };
      notes.push(`No end time was given; shown as ${minutes} minutes.`);
    }
  } else if (startDate) {
    // All-day: Google's end date is EXCLUSIVE (a one-day event ends the next day).
    start = { date: startDate };
    end = { date: addDays(endDate && endDate >= startDate ? endDate : startDate, 1) };
  } else {
    throw new NoDateError();
  }

  const lines: string[] = [];
  if (r.subject_or_course) lines.push(r.subject_or_course);
  if (r.description) lines.push(r.description);
  const instructions = Array.isArray(r.instructions) ? r.instructions.filter((i): i is string => typeof i === 'string') : [];
  if (instructions.length) lines.push('', ...instructions.map((i) => `• ${i}`));
  if (notes.length) lines.push('', ...notes);
  lines.push('', 'Added by NoticeFlow after your approval.');

  return {
    summary: deadline ? `Due: ${r.title}` : r.title,
    description: lines.join('\n').trim(),
    ...(r.location ? { location: r.location } : {}),
    start,
    end,
    extendedProperties: { private: { noticeflowRecordId: r.id, noticeflowVersion: String(r.version) } },
  };
}
