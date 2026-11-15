import type { Logger } from 'pino';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { deleteMessage, readMessages, type QueueName } from '../../queue/client.js';
import { renderCard, sourceRecords } from './cards.js';
import type { TelegramClient } from './client.js';
import { loadState } from './state.js';

const job = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('card'), source_id: z.string().uuid() }),
  z.object({ kind: z.literal('text'), text: z.string().max(4000) }),
]);

export interface OutDeps {
  db: Db; log: Logger; userId: string; client: TelegramClient; webOrigin: string; queue?: QueueName;
}

/**
 * Send one queued bot message to the paired chat (and only there). The message is deleted BEFORE it is sent: if the
 * send then fails or the process dies, nothing is retried, so a reminder or card can be lost but is never doubled.
 */
export async function handleOutMessage(d: OutDeps, msgId: string, raw: unknown): Promise<void> {
  await deleteMessage(d.db, d.queue ?? 'telegram_out', msgId);
  const parsed = job.safeParse(raw);
  if (!parsed.success) return void d.log.error({ msgId }, 'invalid telegram_out message dropped');
  const chatId = (await loadState(d.db, d.userId)).chat_id;
  if (chatId === undefined) return; // unpaired meanwhile: there is nobody to tell

  try {
    if (parsed.data.kind === 'text') return void (await d.client.sendMessage(chatId, parsed.data.text));
    const sourceId = parsed.data.source_id;
    const source = await d.db.selectFrom('source_items').select(['subject', 'status', 'status_detail']).where('id', '=', sourceId).where('user_id', '=', d.userId).executeTakeFirst();
    if (!source) return;
    const card = renderCard(source as never, await sourceRecords(d.db, d.userId, sourceId), d.webOrigin, sourceId);
    await d.client.sendMessage(chatId, card.text, card.markup);
  } catch (err) {
    d.log.warn({ msgId, err: (err as Error).message }, 'telegram send failed; not retrying');
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

/** Poll telegram_out until aborted. shortcut: ~1 message/second to stay inside Telegram's per-chat limit; fine for one user. */
export async function runTelegramOutConsumer(d: OutDeps, signal: AbortSignal, pollMs = 2000, pauseMs = 1100): Promise<void> {
  while (!signal.aborted) {
    try {
      const batch = await readMessages(d.db, d.queue ?? 'telegram_out', 30, 5);
      for (const m of batch) {
        await handleOutMessage(d, m.msgId, m.message);
        await sleep(pauseMs, signal);
      }
      if (batch.length === 0) await sleep(pollMs, signal);
    } catch (err) {
      d.log.error({ err: (err as Error).message }, 'telegram_out consumer error');
      await sleep(pollMs * 2, signal);
    }
  }
}
