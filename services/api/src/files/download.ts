/**
 * Shared by every channel that downloads a user's file (WhatsApp media, Telegram files): the error classes the
 * ingest consumer understands, and a download read that can never buffer more than the size limit.
 */

/** The file cannot be obtained and retrying will not help (expired/unknown file, rejected token, too large). */
export class PermanentMediaError extends Error { readonly jobErrorCode = 'file_unavailable'; }
/** Temporary trouble (network, 5xx, 429). Safe to retry. */
export class TransientMediaError extends Error { readonly jobErrorCode = 'download_failed'; }

/** Read a response body with a hard cap: refuses a declared oversize file, and stops reading as soon as the limit is passed. */
export async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new PermanentMediaError('the file is too large');
  if (!res.body) throw new TransientMediaError('empty download');
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > maxBytes) throw new PermanentMediaError('the file is too large');
      chunks.push(Buffer.from(chunk));
    }
  } catch (e) {
    if (e instanceof PermanentMediaError) throw e;
    throw new TransientMediaError('the download was interrupted');
  }
  return Buffer.concat(chunks);
}
