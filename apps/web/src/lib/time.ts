/**
 * Wall-clock <-> instant conversion in an explicit IANA timezone.
 *
 * <input type="datetime-local"> has no timezone, but a record has one ("Asia/Kolkata"): 09:30 means
 * 09:30 THERE, regardless of where the browser is. Getting this wrong silently shifts exam times.
 */

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function partsIn(date: Date, timeZone: string): Parts {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { year: +p.year!, month: +p.month!, day: +p.day!, hour: +p.hour!, minute: +p.minute!, second: +p.second! };
}

/** Offset of `timeZone` from UTC at this instant, in minutes (IST = +330). */
export function offsetMinutes(date: Date, timeZone: string): number {
  const p = partsIn(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** ISO instant -> "YYYY-MM-DDTHH:mm" wall time in `timeZone` (for datetime-local). */
export function isoToLocalInput(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = partsIn(d, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** "YYYY-MM-DDTHH:mm" wall time in `timeZone` -> ISO string with that zone's offset, or null if invalid. */
export function localInputToIso(local: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi);
  if (new Date(wallAsUtc).getUTCMonth() !== mo - 1) return null; // e.g. 31 February
  // Two passes settle the offset even when it changes (DST) between the guess and the answer.
  let instant = wallAsUtc;
  for (let i = 0; i < 2; i++) instant = wallAsUtc - offsetMinutes(new Date(instant), timeZone) * 60000;
  const off = offsetMinutes(new Date(instant), timeZone);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Human-readable, in the record's own timezone: "Sat, 12 Dec 2026, 9:30 am". */
export function formatInZone(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}

/** "2026-12-14" -> "Mon, 14 Dec 2026" without any timezone shift (a date-only value has no time). */
export function formatDateOnly(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
}
