import { createHash } from 'node:crypto';

/** A fake of the WhatsApp Cloud API media endpoints (Graph API metadata + the signed media download). Test-only. */
export interface FakeMedia {
  bytes: Buffer;
  mime?: string;
  metaStatus?: number;      // HTTP status for the metadata call (default 200)
  downloadStatus?: number;  // HTTP status for the download (default 200)
  sha256?: string | null;   // reported checksum: undefined = the true one, null = omitted
  noContentLength?: boolean;
}

export class FakeGraph {
  media = new Map<string, FakeMedia>();
  requests: { method: string; url: string }[] = [];
  readonly token = 'graph-token-secret';
  private failures = 0;

  /** Make the next N requests fail with HTTP 500 (transient). */
  failNext(n = 1) { this.failures = n; }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    this.requests.push({ method: (init?.method ?? 'GET').toUpperCase(), url: url.href });
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${this.token}`) return new Response('{}', { status: 401 });
    if (this.failures > 0) { this.failures--; return new Response('{}', { status: 500 }); }

    if (url.host === 'graph.facebook.com') {
      const id = url.pathname.split('/').pop()!;
      const m = this.media.get(id);
      if (!m) return new Response(JSON.stringify({ error: { message: 'Unsupported get request' } }), { status: 400 });
      if (m.metaStatus && m.metaStatus !== 200) return new Response('{}', { status: m.metaStatus });
      const sha = m.sha256 === undefined ? createHash('sha256').update(m.bytes).digest('hex') : m.sha256;
      return new Response(
        JSON.stringify({ url: `https://lookaside.example/media/${id}`, mime_type: m.mime ?? 'image/png', file_size: m.bytes.length, ...(sha ? { sha256: sha } : {}) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.host === 'lookaside.example') {
      const m = this.media.get(url.pathname.split('/').pop()!);
      if (!m) return new Response('', { status: 404 });
      if (m.downloadStatus && m.downloadStatus !== 200) return new Response('', { status: m.downloadStatus });
      const headers: Record<string, string> = m.noContentLength ? {} : { 'content-length': String(m.bytes.length) };
      return new Response(new Uint8Array(m.bytes), { status: 200, headers });
    }
    return new Response('{}', { status: 404 });
  };
}

/** Smallest thing the signature sniffer accepts as a PNG (plus a unique tail so each has its own hash). */
export const fakePng = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`fake-png-${tag}`)]);
