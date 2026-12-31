import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Config } from '../../config.js';
import type { Db } from '../../db/client.js';
import { sniffFileType } from '../../files/sniff.js';
import { withContext } from '../../context.js';
import { logger } from '../../logger.js';
import { enqueueJob } from '../../queue/jobs.js';
import type { ObjectStore } from '../../storage.js';

interface Deps {
  cfg: Pick<Config, 'MAX_FILE_SIZE_MB'>;
  db: Db;
  store: ObjectStore;
}

function cleanFilename(name: string | undefined): string | null {
  if (!name) return null;
  const base = path.basename(name).replace(/[\u0000-\u001f]/g, '').trim();
  return base ? base.slice(0, 200) : null;
}

export function uploadsRouter({ cfg, db, store }: Deps): Router {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: cfg.MAX_FILE_SIZE_MB * 1024 * 1024, files: 1 },
  });

  // POST /api/uploads  (multipart, field "file")
  router.post('/', upload.single('file'), (req, res) => withContext({ request_id: res.locals.requestId }, async () => { // multer drops the async context
    const started = Date.now();
    const userId = res.locals.userId as string;
    const file = req.file;
    if (!file) return void res.status(400).json({ error: 'file field is required' });

    const detected = sniffFileType(file.buffer);
    if (!detected || detected.mime === 'audio/ogg') return void res.status(415).json({ error: 'unsupported file type (PDF, PNG, JPEG, WEBP only)' });

    const sha256 = createHash('sha256').update(file.buffer).digest('hex');

    // Exact duplicate of something this user already uploaded: do not create a second source.
    const existing = await db
      .selectFrom('attachments')
      .select(['source_id'])
      .where('user_id', '=', userId)
      .where('sha256', '=', sha256)
      .executeTakeFirst();
    if (existing) return void res.status(200).json({ duplicate: true, source_id: existing.source_id });

    const sourceId = randomUUID();
    const attachmentId = randomUUID();
    const jobId = randomUUID();
    const storagePath = `${userId}/${sourceId}/${sha256.slice(0, 16)}.${detected.ext}`;
    const filename = cleanFilename(file.originalname);

    await store.put(storagePath, file.buffer, detected.mime);
    try {
      // Source + attachment + job + queue message commit together or not at all.
      await db.transaction().execute(async (trx) => {
        await trx
          .insertInto('source_items')
          .values({ id: sourceId, user_id: userId, source_type: 'upload', subject: filename, content_hash: sha256, status: 'queued' })
          .execute();
        await trx
          .insertInto('attachments')
          .values({
            id: attachmentId,
            source_id: sourceId,
            user_id: userId,
            storage_path: storagePath,
            original_filename: filename,
            mime_type: detected.mime,
            detected_type: detected.ext,
            file_size: file.size,
            sha256,
          })
          .execute();
        await enqueueJob(trx, {
          id: jobId, userId, sourceId, type: 'PROCESS_SOURCE', queue: 'process_source',
          message: { source_id: sourceId, user_id: userId, job_type: 'PROCESS_SOURCE', schema_version: '1.1' },
        });
      });
    } catch (err) {
      // Don't leave an orphaned object behind if the DB work failed.
      await store.remove([storagePath]).catch(() => undefined);
      throw err;
    }

    logger.info({ stage: 'upload', notice_id: sourceId, job_id: jobId, duration_ms: Date.now() - started, outcome: 'ok', bytes: file.size }, 'upload stored and queued');
    res.status(201).json({ source_id: sourceId, job_id: jobId, attachment_id: attachmentId });
  }));

  return router;
}
