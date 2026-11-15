import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { requestCalendarCreate } from '../calendar/service.js';
import { decideRecords, HttpError } from '../records/service.js';
import { ingestMessage, type WhatsappQueues, DEFAULT_QUEUES } from '../whatsapp/ingest.js';
import { approvedCard, sourceRecords } from './cards.js';
import { esc, type Markup, type TelegramClient } from './client.js';
import type { ParsedUpdate } from './parse.js';
import { codeMatches, isPaired, loadState, patchState, type TgState } from './state.js';

export interface TgDeps {
  db: Db;
  log: Logger;
  userId: string;
  client: TelegramClient;
  webOrigin: string;
  queues?: WhatsappQueues;
}

const HELP =
  "Send me a notice: type or forward text, a photo, a PDF or a voice note. I'll read it and show what I found.\n" +
  'Nothing is approved or added to your calendar until you press a button.';

/** A failed chat call must never stop update processing (the offset has to move on), and never logs the token. */
async function safe(d: TgDeps, what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    d.log.warn({ what, err: (err as Error).message }, 'telegram call failed');
  }
}

const say = (d: TgDeps, chatId: number, text: string, markup?: Markup) => safe(d, 'sendMessage', () => d.client.sendMessage(chatId, text, markup));

/**
 * One update from the paired owner or a stranger. Strangers get nothing and nothing of theirs is stored; the only
 * thing a non-paired person can do is present a valid one-time pairing code.
 */
export async function handleUpdate(d: TgDeps, u: ParsedUpdate): Promise<void> {
  const st = await loadState(d.db, d.userId);
  if (u.kind === 'callback') return handleCallback(d, st, u);
  if (!u.isPrivate) return; // groups and channels are never read

  if (u.command?.name === 'start' && u.command.args) return pair(d, st, u);

  const owner = isPaired(st) && u.userId === st.telegram_user_id && u.chatId === st.chat_id;
  if (!owner) return;

  if (u.command) return void (await say(d, u.chatId, HELP));

  const outcome = await ingestMessage(d.db, d.userId, [String(u.userId)], u.msg, d.queues ?? DEFAULT_QUEUES, 'telegram');
  if (outcome === 'unsupported') {
    await say(d, u.chatId, `I can't read that yet (${esc(u.msg.type)}). Send text, a photo, a PDF or a voice note.`);
  } else if (outcome !== 'duplicate') {
    await say(d, u.chatId, 'Got it, reading…');
  }
}

async function pair(d: TgDeps, st: TgState, u: Extract<ParsedUpdate, { kind: 'message' }>): Promise<void> {
  if (!codeMatches(st, u.command!.args)) {
    return void (await say(d, u.chatId, 'That pairing link is invalid or has expired. Create a new one in NoticeFlow under Settings, then Telegram.'));
  }
  await patchState(d.db, d.userId, { telegram_user_id: u.userId, chat_id: u.chatId, paired_at: new Date().toISOString() }, ['pairing']);
  await say(d, u.chatId, `Paired. ${HELP}`);
}

const ACTION = /^(ap|rj|cal):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Button presses. The callback data is only "<verb>:<source id>"; what it may do is re-derived from the database
 * every time (the owner's drafts of that source), so an old or replayed button can never do more than its card said.
 */
async function handleCallback(d: TgDeps, st: TgState, u: Extract<ParsedUpdate, { kind: 'callback' }>): Promise<void> {
  if (!isPaired(st) || u.userId !== st.telegram_user_id) return; // not the owner: no reaction at all
  const ack = (text?: string) => safe(d, 'answerCallbackQuery', () => d.client.answerCallbackQuery(u.id, text));
  const edit = (text: string, markup?: Markup) =>
    u.chatId !== null && u.messageId !== null ? safe(d, 'editMessageText', () => d.client.editMessageText(u.chatId!, u.messageId!, text, markup)) : Promise.resolve();

  const m = ACTION.exec(u.data);
  if (!m) return void (await ack('That button is no longer valid.'));
  const [, verb, sourceId] = m as unknown as [string, string, string];
  const records = await sourceRecords(d.db, d.userId, sourceId);

  if (verb === 'cal') {
    const ids = records.filter((r) => r.status === 'approved').map((r) => r.id);
    if (ids.length === 0) return void (await ack('Nothing approved to add.'));
    try {
      const res = await requestCalendarCreate(d.db, d.userId, ids);
      await ack(res.queued.length ? undefined : (res.skipped[0]?.reason ?? 'Nothing to add.'));
      if (res.queued.length) await edit(`Adding ${res.queued.length} to Google Calendar…`);
    } catch (err) {
      await ack(err instanceof HttpError ? err.message : 'Could not add to Google Calendar.');
    }
    return;
  }

  const ids = records.filter((r) => r.status === 'draft' && r.mine).map((r) => r.id);
  if (ids.length === 0) return void (await ack('Nothing left to decide here.'));
  const decision = verb === 'ap' ? 'approve' : 'reject';
  const res = await decideRecords(d.db, d.userId, ids, decision, 'telegram');
  await ack();
  if (decision === 'approve') {
    const card = approvedCard(res.updated.length, res.skipped.length, d.webOrigin, sourceId);
    await edit(card.text, card.markup);
  } else {
    await edit(`Rejected ${res.updated.length} record${res.updated.length === 1 ? '' : 's'}.`);
  }
}
