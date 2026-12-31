import type { Logger } from 'pino';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { archiveMessage, deleteMessage, readMessages, sendMessage, setVisibility, type QueueMessage, type QueueName } from '../../queue/client.js';
import { scheduleRetry, startAttempt } from '../../queue/jobs.js';
import { sleep } from '../../queue/retry.js';
import { withContext } from '../../context.js';
import { FAILS_ON_FIRST_TRY, TIMEOUT_ERROR, keyFromStoragePath, recordsFor, SEED } from './seed.js';

const RETRY_SECONDS = 5;
const VISIBILITY_SECONDS = 60;
const PARALLEL = 5; // visitors should not wait for each other's pretend processing time

const jobSchema = z.object({ job_id: z.string().uuid(), source_id: z.string().uuid(), user_id: z.string().uuid(), request_id: z.string().optional() });

export interface ProcessorDeps { db: Db; log: Logger; processingMs: number; queue?: QueueName; resultsQueue?: QueueName }

/**
 * Stands in for the Python worker: takes the same job messages and answers on the same results queue, with records
 * prepared in advance for each bundled sample. It never opens a file or calls a provider.
 */
export async function processDemoJob(deps: ProcessorDeps, msg: QueueMessage, signal: AbortSignal): Promise<void> {
  const { db, log, queue = 'process_source', resultsQueue = 'extraction_results' } = deps;
  const parsed = jobSchema.safeParse(msg.message);
  if (!parsed.success) return archiveMessage(db, queue, msg.msgId);
  const j = parsed.data;
  const ref = { jobId: j.job_id, userId: j.user_id };
  await withContext({ request_id: j.request_id, job_id: j.job_id, notice_id: j.source_id, stage: 'extraction' }, async () => {
    const started = Date.now();
    // False also when the workspace has been swept away meanwhile.
    if (!(await startAttempt(db, ref, Math.min(msg.readCount, 3)))) return deleteMessage(db, queue, msg.msgId);
    await db.updateTable('source_items').set({ status: 'processing' }).where('id', '=', j.source_id).where('user_id', '=', j.user_id).execute();
    await sleep(deps.processingMs, signal);
    if (signal.aborted) return; // shutting down: the message comes back, or the restart clears it

    const file = await db.selectFrom('attachments').select(['id', 'storage_path']).where('source_id', '=', j.source_id).where('user_id', '=', j.user_id).executeTakeFirst();
    const key = file && keyFromStoragePath(file.storage_path as string);
    if (!key || !SEED[key]) return archiveMessage(db, queue, msg.msgId);

    if (key === FAILS_ON_FIRST_TRY && msg.readCount === 1) {
      await scheduleRetry(db, ref, TIMEOUT_ERROR, RETRY_SECONDS);
      await setVisibility(db, queue, msg.msgId, RETRY_SECONDS);
      log.warn({ outcome: 'retry', attempt: 1, retry_in_s: RETRY_SECONDS, duration_ms: Date.now() - started }, 'demo extraction');
      return;
    }
    await db.transaction().execute(async (trx) => {
      await sendMessage(trx, resultsQueue, {
        job_id: j.job_id, source_id: j.source_id, user_id: j.user_id, status: 'complete', schema_version: '1.1', records: recordsFor(key, file.id as string),
        ...(j.request_id ? { request_id: j.request_id } : {}),
      });
      await deleteMessage(trx, queue, msg.msgId);
    });
    log.info({ outcome: 'ok', attempt: msg.readCount, duration_ms: Date.now() - started }, 'demo extraction');
  });
}

export async function runDemoProcessor(deps: ProcessorDeps, signal: AbortSignal, pollMs = 1000): Promise<void> {
  while (!signal.aborted) {
    let found = 0;
    try {
      const messages = await readMessages(deps.db, deps.queue ?? 'process_source', VISIBILITY_SECONDS, PARALLEL);
      await Promise.all(messages.map((m) => processDemoJob(deps, m, signal)));
      found = messages.length;
    } catch (err) {
      deps.log.error({ err }, 'demo processor failed; the message returns after its visibility timeout');
    }
    if (found === 0) await sleep(pollMs, signal);
  }
}
