import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { sql, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import { z } from 'zod';
import extractionResultSchema from '@noticeflow/schemas/extraction-result.schema.json' with { type: 'json' };
import noticeRecordSchema from '@noticeflow/schemas/notice-record.schema.json' with { type: 'json' };
import type { ExtractionResultMessage } from '@noticeflow/schemas/generated/extraction-result';
import type { Db } from '../db/client.js';
import { insertDraftRecords } from '../modules/records/persist.js';
import { queueNote, queueOutcomeCard } from '../modules/telegram/notify.js';
import { archiveMessage, deleteMessage, readMessages, sendMessage, type QueueMessage, type QueueName } from './client.js';
import { failJob, processMessage, succeedJob } from './jobs.js';
import { decide, sleep } from './retry.js';

// ajv and ajv-formats are CommonJS with a `default` export; NodeNext types the default import as the module.
const Ajv2020 = Ajv2020Module as unknown as typeof Ajv2020Module.default;
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;

const DEFAULT_QUEUE: QueueName = 'extraction_results';
const MAX_ATTEMPTS = 5;
const VISIBILITY_SECONDS = 60;

export type ValidateResult = (m: unknown) => { ok: true; value: ExtractionResultMessage } | { ok: false; error: string };

export function createResultValidator(): ValidateResult {
  const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
  addFormats(ajv);
  ajv.addSchema(noticeRecordSchema);
  const validate = ajv.compile<ExtractionResultMessage>(extractionResultSchema);
  return (m) =>
    validate(m) ? { ok: true, value: m } : { ok: false, error: ajv.errorsText(validate.errors, { dataVar: 'message' }) };
}

const ids = z.object({ job_id: z.string().uuid(), source_id: z.string().uuid(), user_id: z.string().uuid() });

/**
 * Best effort: a message we cannot apply may still carry usable ids. If it does, mark that job and source
 * failed (scoped by user_id) so the dashboard shows a failure and a manual retry is possible.
 */
export async function failJobFromBadResult(trx: Transaction<any>, raw: unknown, code: string, detail: string, msgId: string, telegramQueue: QueueName = 'telegram_out', queue: QueueName = DEFAULT_QUEUE): Promise<boolean> {
  const parsed = ids.safeParse(raw);
  if (!parsed.success) return false;
  const { job_id, source_id, user_id } = parsed.data;
  const settled = await trx.selectFrom('processing_jobs').select('id').where('id', '=', job_id).where('user_id', '=', user_id).where('status', '=', 'succeeded').executeTakeFirst();
  if (settled) return false; // a stray message must not undo a finished job
  if (!(await failJob(trx, { jobId: job_id, userId: user_id, sourceId: source_id }, { code, message: detail }, queue, msgId))) return false;
  await trx
    .updateTable('source_items')
    .set({ status: 'failed', status_detail: detail })
    .where('id', '=', source_id)
    .where('user_id', '=', user_id)
    .execute();
  await queueOutcomeCard(trx, telegramQueue, user_id, source_id);
  return true;
}

export interface ResultDeps {
  db: Db;
  log: Logger;
  validate: ValidateResult;
  /** Where results are read from (tests and the demo tests use dedicated queues). */
  queue?: QueueName;
  /** Where Telegram reply cards are queued (tests use a dedicated queue). */
  telegramQueue?: QueueName;
}

/**
 * Apply one message from Python. Everything (status updates, optional re-enqueue, message removal)
 * happens in one transaction so a crash cannot leave a half-applied result.
 */
export async function handleResultMessage({ db, log, validate, telegramQueue = 'telegram_out', queue: QUEUE = DEFAULT_QUEUE }: ResultDeps, msg: QueueMessage): Promise<void> {
  if (decide(msg.readCount, MAX_ATTEMPTS) === 'dead_letter') {
    log.error({ msgId: msg.msgId, readCount: msg.readCount }, 'extraction result exceeded max attempts; archiving');
    await db.transaction().execute(async (trx) => {
      await failJobFromBadResult(trx, msg.message, 'result_not_saved', 'The notice was read, but the result could not be saved.', msg.msgId, telegramQueue, QUEUE);
      await archiveMessage(trx, QUEUE, msg.msgId);
    });
    return;
  }

  const checked = validate(msg.message);
  if (!checked.ok) {
    // A malformed message will never become valid: archive instead of retrying forever.
    log.error({ msgId: msg.msgId, error: checked.error }, 'invalid extraction result; archiving');
    await db.transaction().execute(async (trx) => {
      // Do not leave the job hanging in "running": surface the failure to the user if we can identify it.
      await failJobFromBadResult(trx, msg.message, 'invalid_result', `Worker returned an invalid result: ${checked.error}`.slice(0, 500), msg.msgId, telegramQueue, QUEUE);
      await archiveMessage(trx, QUEUE, msg.msgId);
    });
    return;
  }
  const r = checked.value;

  await db.transaction().execute(async (trx) => {
    const ref = { jobId: r.job_id, userId: r.user_id };
    const job = await trx.selectFrom('processing_jobs').select('status').where('id', '=', r.job_id).where('user_id', '=', r.user_id).where('source_id', '=', r.source_id).forUpdate().executeTakeFirst();
    if (!job || job.status === 'succeeded') {
      // Unknown job, or a second result for a finished one (the worker was slow and its message was delivered twice):
      // applying it would duplicate the drafts.
      log.error({ msgId: msg.msgId }, job ? 'job already has a result; archiving the extra one' : 'result references unknown job; archiving');
      await archiveMessage(trx, QUEUE, msg.msgId);
      return;
    }
    const retryAfter = r.retry_after_seconds ?? 900;
    if (r.status === 'complete') {
      await succeedJob(trx, ref);
    } else if (r.status === 'failed') {
      await failJob(trx, ref, { code: r.error_code ?? 'extraction_failed', message: r.error ?? 'The notice could not be read.' }, 'process_source');
    } else {
      await trx.updateTable('processing_jobs')
        .set({ status: 'waiting_quota', last_error: r.error ?? null, last_error_code: 'quota', next_retry_at: sql`now() + make_interval(secs => ${retryAfter})` })
        .where('id', '=', r.job_id).where('user_id', '=', r.user_id).execute();
    }

    // Read before the update: a quota wait is announced once, not on every retry.
    const before = await trx.selectFrom('source_items').select('status_detail').where('id', '=', r.source_id).where('user_id', '=', r.user_id).executeTakeFirst();
    const sourceStatus = r.status === 'complete' ? 'extracted' : r.status === 'failed' ? 'failed' : 'queued';
    await trx
      .updateTable('source_items')
      .set({ status: sourceStatus, status_detail: r.error ?? null })
      .where('id', '=', r.source_id)
      .where('user_id', '=', r.user_id)
      .execute();

    if (r.status === 'waiting_quota') {
      // Never drop data on quota exhaustion: retry later.
      const msgId = await sendMessage(
        trx,
        'process_source',
        { job_id: r.job_id, source_id: r.source_id, user_id: r.user_id, job_type: 'PROCESS_SOURCE', schema_version: '1.1', ...(r.request_id ? { request_id: r.request_id } : {}) },
        retryAfter,
      );
      await trx.updateTable('processing_jobs').set({ queue_msg_id: msgId }).where('id', '=', r.job_id).where('user_id', '=', r.user_id).execute();
    }

    if (r.status === 'complete') {
      const inserted = await insertDraftRecords(
        trx,
        { userId: r.user_id, sourceId: r.source_id, extractionRunId: r.extraction_run_id ?? null },
        r.records,
      );
      log.info({ jobId: r.job_id, received: r.records.length, inserted }, 'draft records persisted');
    }

    // A Telegram source always gets a message (same transaction: no message without the outcome).
    if (r.status !== 'waiting_quota') {
      await queueOutcomeCard(trx, telegramQueue, r.user_id, r.source_id);
    } else if (before?.status_detail !== (r.error ?? null)) {
      await queueNote(trx, telegramQueue, r.user_id, r.source_id, "The AI service is busy or out of its daily allowance right now. I'll keep retrying and send the result when it's done.");
    }

    await deleteMessage(trx, QUEUE, msg.msgId);
  });

  log.info({ jobId: r.job_id, sourceId: r.source_id, status: r.status }, 'extraction result applied');
}

/** Poll the extraction_results queue until aborted. */
export async function runResultsConsumer(deps: ResultDeps, signal: AbortSignal, pollMs = 2000): Promise<void> {
  const QUEUE = deps.queue ?? DEFAULT_QUEUE;
  deps.log.info('extraction_results consumer started');
  while (!signal.aborted) {
    let messages: QueueMessage[] = [];
    try {
      messages = await readMessages(deps.db, QUEUE, VISIBILITY_SECONDS, 1); // one at a time: a shutdown never strands a batch
    } catch (err) {
      deps.log.error({ err }, 'failed to read extraction_results');
    }
    for (const msg of messages) {
      // A failure here is not an extraction attempt, so the job row is left alone until the limit is reached.
      await processMessage({ db: deps.db, log: deps.log, queue: QUEUE, stage: 'result', maxAttempts: MAX_ATTEMPTS, trackJob: false, handle: (m) => handleResultMessage(deps, m) }, msg);
    }
    if (messages.length === 0) await sleep(pollMs, signal);
  }
  deps.log.info('extraction_results consumer stopped');
}
