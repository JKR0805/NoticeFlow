import type { Transaction } from 'kysely';
import { sendMessage, type QueueName } from '../../queue/client.js';

/**
 * Tell the Telegram user how their notice ended up. Every way a Telegram source can finish (records found, nothing
 * found, failed, duplicate, unsupported, waiting for quota) must produce a message, or the bot goes silent after
 * "Got it, reading…". Called inside the same transaction that records the outcome, so the message exists iff the
 * outcome does. Sources from other channels are left alone.
 */
async function isTelegram(trx: Transaction<any>, userId: string, sourceId: string): Promise<boolean> {
  const src = await trx.selectFrom('source_items').select('source_type').where('id', '=', sourceId).where('user_id', '=', userId).executeTakeFirst();
  return src?.source_type === 'telegram';
}

/** The outcome card (rendered from the database when it is sent). */
export async function queueOutcomeCard(trx: Transaction<any>, queue: QueueName, userId: string, sourceId: string): Promise<void> {
  if (await isTelegram(trx, userId, sourceId)) await sendMessage(trx, queue, { kind: 'card', source_id: sourceId });
}

/** A short plain-text note. */
export async function queueNote(trx: Transaction<any>, queue: QueueName, userId: string, sourceId: string, text: string): Promise<void> {
  if (await isTelegram(trx, userId, sourceId)) await sendMessage(trx, queue, { kind: 'text', text });
}
