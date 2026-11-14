import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import type { ObjectStore } from '../../storage.js';

const SIGNED_URL_TTL_SECONDS = 120;

/**
 * Internal endpoints for the Python worker. Mounted behind requireServiceToken and never exposed publicly.
 * The worker has no Storage credentials; it asks Node for a short-lived signed URL per attachment.
 */
export function internalRouter({ db, store }: { db: Db; store: ObjectStore }): Router {
  const router = Router();

  router.post('/attachments/:id/signed-url', async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: 'invalid attachment id' });

    const row = await db
      .selectFrom('attachments')
      .select(['storage_path', 'mime_type', 'sha256', 'file_size'])
      .where('id', '=', id.data)
      .executeTakeFirst();
    if (!row) return void res.status(404).json({ error: 'attachment not found' });

    const url = await store.signedUrl(row.storage_path as string, SIGNED_URL_TTL_SECONDS);
    res.json({ url, mime_type: row.mime_type, sha256: row.sha256, file_size: Number(row.file_size), expires_in: SIGNED_URL_TTL_SECONDS });
  });

  return router;
}
