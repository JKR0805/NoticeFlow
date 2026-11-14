/**
 * Minimal WhatsApp Cloud API media client (Graph API). `fetch` is injectable for tests.
 * The access token is sent only to graph.facebook.com / Meta's media host and never appears in an error
 * message or log. Media URLs are short-lived, so they are used immediately and never stored.
 */

/** The file cannot be obtained and retrying will not help (expired/unknown media, rejected token). */
export class PermanentMediaError extends Error {}
/** Temporary trouble (network, 5xx, 429). Safe to retry. */
export class TransientMediaError extends Error {}

export interface MediaMeta { url: string; mime_type: string | null; sha256: string | null; file_size: number | null }

type Fetch = typeof fetch;

export class GraphClient {
  constructor(
    private accessToken: string,
    private version: string,
    private http: Fetch = fetch,
    private base = 'https://graph.facebook.com',
  ) {}

  private headers() {
    return { Authorization: `Bearer ${this.accessToken}` };
  }

  private classify(status: number): never {
    if (status === 401 || status === 403) throw new PermanentMediaError('WhatsApp rejected the access token');
    if (status === 400 || status === 404 || status === 410) throw new PermanentMediaError('the file is no longer available from WhatsApp');
    throw new TransientMediaError(`WhatsApp returned ${status}`); // 429, 5xx, anything unexpected
  }

  async getMedia(mediaId: string): Promise<MediaMeta> {
    if (!/^[0-9A-Za-z_-]{1,200}$/.test(mediaId)) throw new PermanentMediaError('invalid media id'); // never put odd text into a URL path
    let res: Response;
    try {
      res = await this.http(`${this.base}/${this.version}/${mediaId}`, { headers: this.headers() });
    } catch {
      throw new TransientMediaError('could not reach WhatsApp');
    }
    if (!res.ok) this.classify(res.status);
    const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!j || typeof j.url !== 'string') throw new TransientMediaError('WhatsApp returned no download URL');
    return {
      url: j.url,
      mime_type: typeof j.mime_type === 'string' ? j.mime_type : null,
      sha256: typeof j.sha256 === 'string' ? j.sha256.toLowerCase() : null,
      file_size: typeof j.file_size === 'number' ? j.file_size : typeof j.file_size === 'string' ? Number(j.file_size) || null : null,
    };
  }

  /** Download with a hard size cap: stops reading as soon as the limit is exceeded. */
  async download(url: string, maxBytes: number): Promise<Buffer> {
    let res: Response;
    try {
      res = await this.http(url, { headers: this.headers() });
    } catch {
      throw new TransientMediaError('could not reach WhatsApp');
    }
    if (!res.ok) this.classify(res.status);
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
}
