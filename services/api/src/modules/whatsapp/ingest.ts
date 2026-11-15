import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/client.js';
import { sendMessage, type QueueName } from '../../queue/client.js';
import type { InboundMessage } from './parse.js';

/**
 * Webhook processing (plan §8.5-8.6). Runs per message in ONE transaction:
 *   receipt (dedup key) + source row + job row + queue message commit together or not at all.
 * It NEVER downloads media and never calls AI: the webhook must answer Meta quickly, so media is fetched
 * later by the ingest consumer. Unknown senders are quarantined and nothing of theirs is stored or fetched.
 * Shared by the Telegram poller: `channel` picks the labels and the fetch job; the rest is identical.
 */

export type Channel = 'whatsapp' | 'telegram';
const CHANNELS = {
  whatsapp: { label: 'WhatsApp', jobType: 'FETCH_WHATSAPP_MEDIA', kind: 'fetch_whatsapp_media' },
  telegram: { label: 'Telegram', jobType: 'FETCH_TELEGRAM_FILE', kind: 'fetch_telegram_file' },
} as const;

export interface WhatsappQueues { ingest: QueueName; processSource: QueueName }
export const DEFAULT_QUEUES: WhatsappQueues = { ingest: 'ingest', processSource: 'process_source' };

export type IngestOutcome = 'duplicate' | 'quarantined' | 'unsupported' | 'text_queued' | 'media_queued';

const SCHEMA_VERSION = '1.1';
const MAX_SKEW_SECONDS = 60 * 60 * 24 * 30; // ignore a timestamp more than 30 days off: use "now" instead

/** When Meta received the message. Used as the date anchor for relative dates ("tomorrow"). */
function receivedAt(ts: number | null, now = Date.now()): Date {
  if (ts === null) return new Date(now);
  const ms = ts * 1000;
  return Math.abs(now - ms) > MAX_SKEW_SECONDS * 1000 || ms > now + 5 * 60 * 1000 ? new Date(now) : new Date(ms);
}

const snippet = (t: string | null, fallback: string) => (t ? `${fallback}: ${t.replace(/\s+/g, ' ').slice(0, 60)}` : fallback);

export async function ingestMessage(
  db: Db,
  userId: string,
  allowlist: string[],
  msg: InboundMessage,
  queues: WhatsappQueues = DEFAULT_QUEUES,
  channel: Channel = 'whatsapp',
): Promise<IngestOutcome> {
  const ch = CHANNELS[channel];
  return db.transaction().execute(async (trx) => {
    // Meta redelivers: the unique (channel, external_id) key makes a repeat a no-op. Only a minimal receipt is kept.
    const receipt = await trx
      .insertInto('inbound_events')
      .values({ user_id: userId, channel, external_id: msg.id, payload: JSON.stringify({ type: msg.type, timestamp: msg.timestamp }) })
      .onConflict((oc) => oc.columns(['channel', 'external_id']).doNothing())
      .executeTakeFirst();
    if (Number(receipt.numInsertedOrUpdatedRows ?? 0) === 0) return 'duplicate';

    const sourceId = randomUUID();
    const base = { id: sourceId, user_id: userId, source_type: channel, external_message_id: msg.id, sender: msg.from, received_at: receivedAt(msg.timestamp) };
    const linkReceipt = () => trx.updateTable('inbound_events').set({ source_id: sourceId }).where('channel', '=', channel).where('external_id', '=', msg.id).execute();

    // 1. Who is this? Anyone can message the number; only allow-listed senders are processed.
    if (!allowlist.includes(msg.from)) {
      await trx.insertInto('source_items').values({ ...base, subject: 'Message from an unknown sender', status: 'quarantined', status_detail: 'unknown sender: not on your allowed list' }).execute();
      await linkReceipt();
      return 'quarantined'; // no body stored, no media fetched
    }

    // 2. Types we cannot process are kept visibly, never dropped silently.
    if (msg.kind === 'unsupported') {
      await trx.insertInto('source_items').values({ ...base, subject: `${ch.label} ${msg.type}`, status: 'unsupported', status_detail: `unsupported message type: ${msg.type}` }).execute();
      await linkReceipt();
      return 'unsupported';
    }

    const jobId = randomUUID();
    const common = { job_id: jobId, source_id: sourceId, user_id: userId, schema_version: SCHEMA_VERSION };

    if (msg.kind === 'text') {
      await trx.insertInto('source_items').values({ ...base, subject: snippet(msg.text, `${ch.label} message`), body_text: msg.text, status: 'queued' }).execute();
      await trx.insertInto('processing_jobs').values({ id: jobId, user_id: userId, source_id: sourceId, job_type: 'PROCESS_SOURCE', status: 'queued' }).execute();
      const msgId = await sendMessage(trx, queues.processSource, { ...common, job_type: 'PROCESS_SOURCE' });
      await trx.updateTable('processing_jobs').set({ queue_msg_id: msgId }).where('id', '=', jobId).where('user_id', '=', userId).execute();
      await linkReceipt();
      return 'text_queued';
    }

    // media: record it and queue the download. The file itself is fetched later, outside this request.
    const label = msg.media!.filename ?? snippet(msg.text, `${ch.label} ${msg.type}`);
    await trx.insertInto('source_items').values({ ...base, subject: label, body_text: msg.text, status: 'fetching' }).execute();
    await trx.insertInto('processing_jobs').values({ id: jobId, user_id: userId, source_id: sourceId, job_type: ch.jobType, status: 'queued' }).execute();
    const msgId = await sendMessage(trx, queues.ingest, {
      ...common, kind: ch.kind, media_id: msg.media!.id, filename: msg.media!.filename,
    });
    await trx.updateTable('processing_jobs').set({ queue_msg_id: msgId }).where('id', '=', jobId).where('user_id', '=', userId).execute();
    await linkReceipt();
    return 'media_queued';
  });
}

export async function loadAllowlist(db: Db, userId: string): Promise<string[]> {
  const row = await db.selectFrom('integrations').select('sender_allowlist').where('user_id', '=', userId).where('kind', '=', 'whatsapp').executeTakeFirst();
  return ((row?.sender_allowlist as string[] | undefined) ?? []).map(String);
}
