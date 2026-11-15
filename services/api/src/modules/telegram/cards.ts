import type { Db } from '../../db/client.js';
import { matchesProfile } from '../records/profileMatch.js';
import { esc, type Markup } from './client.js';

/** What the bot shows for one source: its records, split into the ones that apply to this student and the rest. */
export interface CardRecord {
  id: string; record_type: string; title: string; status: string; timezone: string; warnings: unknown;
  start_at: Date | null; start_date: string | null; due_at: Date | null; due_date: string | null; mine: boolean;
}

export async function sourceRecords(db: Db, userId: string, sourceId: string): Promise<CardRecord[]> {
  const profile = await db.selectFrom('profiles').select(['branch', 'section', 'semester']).where('user_id', '=', userId).executeTakeFirst();
  const rows = await db
    .selectFrom('notice_records')
    .select(['id', 'record_type', 'title', 'status', 'applies_to', 'timezone', 'warnings', 'start_at', 'start_date', 'due_at', 'due_date'])
    .where('user_id', '=', userId)
    .where('source_id', '=', sourceId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map((r) => ({ ...r, mine: matchesProfile(r.applies_to as never, profile as never) }) as CardRecord);
}

/** "12 Dec 2026, 09:30" in the record's own time zone, or "12 Dec 2026" for a date-only value (never invents a time). */
export function whenText(r: Pick<CardRecord, 'timezone' | 'start_at' | 'start_date' | 'due_at' | 'due_date'>): string {
  const at = r.due_at ?? r.start_at;
  const prefix = r.due_at || r.due_date ? 'due ' : '';
  if (at) {
    return prefix + new Intl.DateTimeFormat('en-GB', { timeZone: r.timezone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at));
  }
  const date = r.due_date ?? r.start_date;
  if (date) return prefix + new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${date}T00:00:00Z`));
  return 'no date';
}

const MAX_LINES = 8;
// Telegram rejects the whole message if a button URL is not a public https address (e.g. http://localhost).
const linkRow = (webOrigin: string, sourceId: string) =>
  webOrigin.startsWith('https://') ? [[{ text: 'Open in dashboard', url: `${webOrigin}/#/source/${sourceId}` }]] : [];

export interface Card { text: string; markup?: Markup }

/** The reply sent once extraction finishes. Built from the database at send time, so it is never stale. */
export function renderCard(
  source: { subject: string | null; status: string; status_detail: string | null },
  records: CardRecord[],
  webOrigin: string,
  sourceId: string,
): Card {
  if (source.status === 'duplicate') return { text: "I already have this exact file, so I didn't read it again. Look for the earlier notice in the dashboard." };
  if (source.status === 'unsupported') return { text: `I can't read that${source.status_detail ? `: ${esc(source.status_detail)}` : '.'}` };
  if (source.status === 'failed') return { text: `I couldn't read that${source.status_detail ? `: ${esc(source.status_detail)}` : '.'}` };
  const drafts = records.filter((r) => r.status === 'draft');
  if (records.length === 0) return { text: "I couldn't find any dates or tasks in that." };
  if (drafts.length === 0) return { text: 'Those records were already handled in the dashboard.' };

  const mine = drafts.filter((r) => r.mine);
  const pool = mine.length ? mine : drafts;
  const shown = pool.slice(0, MAX_LINES);
  const lines = shown.map(
    (r) => `• <b>${esc(r.title.slice(0, 80))}</b> (${esc(r.record_type)}), ${esc(whenText(r))}${Array.isArray(r.warnings) && r.warnings.length ? ' ⚠' : ''}`,
  );
  const other = drafts.length - mine.length;
  const text = [
    `<b>${drafts.length} record${drafts.length === 1 ? '' : 's'} found</b>${source.subject ? ` in “${esc(source.subject.slice(0, 60))}”` : ''}`,
    ...lines,
    ...(pool.length > shown.length ? [`…and ${pool.length - shown.length} more`] : []),
    ...(mine.length && other > 0 ? [`${other} more apply to other branches (not shown).`] : []),
    mine.length === 0 ? 'None match your profile. Open the dashboard to choose.' : '⚠ means check the date against the original.',
  ].join('\n');
  const rows = [
    ...(mine.length ? [[{ text: `Approve ${mine.length}`, callback_data: `ap:${sourceId}` }, { text: 'Reject', callback_data: `rj:${sourceId}` }]] : []),
    ...linkRow(webOrigin, sourceId),
  ];
  return { text, markup: rows.length ? { inline_keyboard: rows } : undefined };
}

/** Shown after approving: Calendar is a separate, explicit step. */
export function approvedCard(approved: number, skipped: number, webOrigin: string, sourceId: string): Card {
  const text = `Approved ${approved} record${approved === 1 ? '' : 's'}.${skipped ? ` ${skipped} could not be changed (already decided).` : ''}\nNothing is on your calendar yet.`;
  const rows = [...(approved > 0 ? [[{ text: 'Add to Google Calendar', callback_data: `cal:${sourceId}` }]] : []), ...linkRow(webOrigin, sourceId)];
  return { text, markup: rows.length ? { inline_keyboard: rows } : undefined };
}
