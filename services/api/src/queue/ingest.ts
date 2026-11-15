import { createHash, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { sniffFileType } from '../files/sniff.js';
import { DEFAULT_QUEUES, type WhatsappQueues } from '../modules/whatsapp/ingest.js';
import { GraphClient, PermanentMediaError, TransientMediaError } from '../modules/whatsapp/graph.js';
import type { TelegramClient } from '../modules/telegram/client.js';
import { queueOutcomeCard } from '../modules/telegram/notify.js';
import type { ObjectStore } from '../storage.js';
import { archiveMessage, deleteMessage, readMessages, sendMessage, setVisibility, type QueueMessage, type QueueName } from './client.js';
import { backoffSeconds, decide } from './retry.js';

const MAX_ATTEMPTS = 5;
const VISIBILITY_SECONDS = 120;

const jobSchema = z.object({
  kind: z.enum(['fetch_whatsapp_media', 'fetch_telegram_file']), // media_id is a WhatsApp media id or a Telegram file_id
  job_id: z.string().uuid(),
  source_id: z.string().uuid(),
  user_id: z.string().uuid(),
  media_id: z.string().min(1).max(200),
  filename: z.string().nullable().optional(),
});
type Job = z.infer<typeof jobSchema>;

export interface IngestDeps {
  db: Db; log: Logger; store: ObjectStore; maxBytes: number; queues?: WhatsappQueues;
  telegramQueue?: QueueName; // where Telegram outcome cards go (tests use a dedicated queue)
  graph?: GraphClient;       // present when WhatsApp is enabled
  telegram?: TelegramClient; // present when the Telegram bot is enabled
}

const LABEL = { fetch_whatsapp_media: 'WhatsApp', fetch_telegram_file: 'Telegram' } as const;

/** Get the file's bytes from whichever service sent it. `sha256` is the sender-reported checksum, when there is one. */
async function fetchBytes(deps: IngestDeps, job: Job): Promise<{ bytes: Buffer; sha256: string | null }> {
  if (job.kind === 'fetch_telegram_file') {
    if (!deps.telegram) throw new PermanentMediaError('Telegram is not enabled');
    const file = await deps.telegram.getFile(job.media_id);
    if (file.file_size != null && file.file_size > deps.maxBytes) throw new PermanentMediaError('the file is too large');
    return { bytes: await deps.telegram.download(file.file_path, deps.maxBytes), sha256: null };
  }
  if (!deps.graph) throw new PermanentMediaError('WhatsApp is not enabled');
  const meta = await deps.graph.getMedia(job.media_id);
  if (meta.file_size != null && meta.file_size > deps.maxBytes) throw new PermanentMediaError('the file is too large');
  return { bytes: await deps.graph.download(meta.url, deps.maxBytes), sha256: meta.sha256 };
}

type Final = { source: 'failed' | 'unsupported' | 'duplicate'; job: 'failed' | 'succeeded'; detail: string };

async function finish(db: Db, job: Job, f: Final, telegramQueue: QueueName = 'telegram_out') {
  await db.transaction().execute(async (trx) => {
    await trx.updateTable('source_items').set({ status: f.source, status_detail: f.detail }).where('id', '=', job.source_id).where('user_id', '=', job.user_id).execute();
    await trx.updateTable('processing_jobs').set({ status: f.job, last_error: f.job === 'failed' ? f.detail : null, finished_at: new Date() }).where('id', '=', job.job_id).where('user_id', '=', job.user_id).execute();
    await queueOutcomeCard(trx, telegramQueue, job.user_id, job.source_id); // the bot must not go silent after "Got it, reading…"
  });
}

/**
 * Download one WhatsApp attachment (plan §8.7) and hand it to the normal processing pipeline.
 * Idempotent: a redelivered job for a source that is no longer "fetching" does nothing.
 */
async function run(deps: IngestDeps, job: Job): Promise<void> {
  const { db, store } = deps;
  const queues = deps.queues ?? DEFAULT_QUEUES;
  const source = await db.selectFrom('source_items').select(['status']).where('id', '=', job.source_id).where('user_id', '=', job.user_id).executeTakeFirst();
  if (!source || source.status !== 'fetching') return;

  const { bytes, sha256: reported } = await fetchBytes(deps, job);

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // Meta reports a checksum; a mismatch means a corrupted download, which a retry can fix.
  if (reported && reported !== sha256) throw new TransientMediaError('the downloaded file did not match its checksum');

  const detected = sniffFileType(bytes); // identify by content, never by what the sender claimed
  if (!detected) return finish(db, job, { source: 'unsupported', job: 'succeeded', detail: 'unsupported file type (PDF, PNG, JPEG, WEBP or a voice note only)' }, deps.telegramQueue);

  const existing = await db.selectFrom('attachments').select('source_id').where('user_id', '=', job.user_id).where('sha256', '=', sha256).executeTakeFirst();
  if (existing) return finish(db, job, { source: 'duplicate', job: 'succeeded', detail: 'this exact file was already received' }, deps.telegramQueue);

  const path = `${job.user_id}/${job.source_id}/${sha256.slice(0, 16)}.${detected.ext}`;
  await store.put(path, bytes, detected.mime);
  const processJobId = randomUUID();
  try {
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('attachments').values({
        id: randomUUID(), source_id: job.source_id, user_id: job.user_id, storage_path: path, original_filename: job.filename ?? null,
        mime_type: detected.mime, detected_type: detected.ext, file_size: bytes.length, sha256,
      }).execute();
      await trx.updateTable('source_items').set({ status: 'queued', status_detail: null, content_hash: sha256 }).where('id', '=', job.source_id).where('user_id', '=', job.user_id).execute();
      await trx.updateTable('processing_jobs').set({ status: 'succeeded', finished_at: new Date() }).where('id', '=', job.job_id).where('user_id', '=', job.user_id).execute();
      await trx.insertInto('processing_jobs').values({ id: processJobId, user_id: job.user_id, source_id: job.source_id, job_type: 'PROCESS_SOURCE', status: 'queued' }).execute();
      const msgId = await sendMessage(trx, queues.processSource, {
        job_id: processJobId, source_id: job.source_id, user_id: job.user_id, job_type: 'PROCESS_SOURCE', schema_version: '1.1',
      });
      await trx.updateTable('processing_jobs').set({ queue_msg_id: msgId }).where('id', '=', processJobId).where('user_id', '=', job.user_id).execute();
    });
  } catch (err) {
    await store.remove([path]).catch(() => undefined); // do not leave an orphaned object behind
    throw err;
  }
}

export async function handleIngestMessage(deps: IngestDeps, msg: QueueMessage): Promise<void> {
  const { db, log } = deps;
  const queue = (deps.queues ?? DEFAULT_QUEUES).ingest;
  const parsed = jobSchema.safeParse(msg.message);
  if (!parsed.success) {
    log.error({ msgId: msg.msgId }, 'invalid ingest job; archiving');
    await archiveMessage(db, queue, msg.msgId);
    return;
  }
  const job = parsed.data;

  if (decide(msg.readCount, MAX_ATTEMPTS) === 'dead_letter') {
    await finish(db, job, { source: 'failed', job: 'failed', detail: `Could not download the file from ${LABEL[job.kind]} after several tries.` }, deps.telegramQueue);
    await archiveMessage(db, queue, msg.msgId);
    return;
  }

  try {
    await run(deps, job);
  } catch (err) {
    if (err instanceof PermanentMediaError) {
      log.warn({ jobId: job.job_id }, 'whatsapp media job failed permanently');
      await finish(db, job, { source: 'failed', job: 'failed', detail: `Could not get the file from ${LABEL[job.kind]}: ${err.message}.` }, deps.telegramQueue);
    } else {
      throw err; // transient: the consumer loop backs off and retries
    }
  }
  await deleteMessage(db, queue, msg.msgId);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

export async function runIngestConsumer(deps: IngestDeps, signal: AbortSignal, pollMs = 2000): Promise<void> {
  const queue = (deps.queues ?? DEFAULT_QUEUES).ingest;
  deps.log.info('ingest consumer started');
  while (!signal.aborted) {
    let messages: QueueMessage[] = [];
    try {
      messages = await readMessages(deps.db, queue, VISIBILITY_SECONDS, 5);
    } catch (err) {
      deps.log.error({ err }, 'failed to read ingest queue');
    }
    for (const msg of messages) {
      try {
        await handleIngestMessage(deps, msg);
      } catch (err) {
        deps.log.warn({ err: (err as Error).message, msgId: msg.msgId }, 'ingest job failed; will retry');
        await setVisibility(deps.db, queue, msg.msgId, backoffSeconds(msg.readCount)).catch(() => undefined);
      }
    }
    if (messages.length === 0) await sleep(pollMs, signal);
  }
}
