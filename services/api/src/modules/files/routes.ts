import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import type { ObjectStore } from '../../storage.js';

const VIEW_URL_TTL_SECONDS = 300;

/** Short-lived signed URLs so the browser can show the ORIGINAL next to the extracted records. */
export function filesRouter({ db, store }: { db: Db; store: ObjectStore }): Router {
  const router = Router();

  router.get('/:id/url', async (req, res) => {
    const userId = res.locals.userId as string;
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: 'invalid attachment id' });
    const row = await db
      .selectFrom('attachments')
      .select(['storage_path', 'mime_type', 'original_filename'])
      .where('id', '=', id.data)
      .where('user_id', '=', userId) // the signed URL is only issued for the caller's own files
      .executeTakeFirst();
    if (!row) return void res.status(404).json({ error: 'attachment not found' });
    const url = await store.signedUrl(row.storage_path as string, VIEW_URL_TTL_SECONDS);
    res.json({ url, mime_type: row.mime_type, filename: row.original_filename, expires_in: VIEW_URL_TTL_SECONDS });
  });

  return router;
}
