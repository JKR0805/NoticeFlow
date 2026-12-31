import { describe, expect, it } from 'vitest';
import { PermanentMediaError, TransientMediaError, readCapped } from './download.js';

const stream = (chunks: Uint8Array[], failAfter?: number) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      chunks.forEach((x, i) => { if (failAfter !== undefined && i >= failAfter) return; c.enqueue(x); });
      if (failAfter === undefined) c.close();
      else c.error(new Error('connection reset'));
    },
  });
const res = (body: ReadableStream<Uint8Array> | null, headers: Record<string, string> = {}) => new Response(body, { headers });
const bytes = (n: number) => new Uint8Array(n).fill(7);

describe('readCapped', () => {
  it('returns the whole body when it fits', async () => {
    const out = await readCapped(res(stream([bytes(3), bytes(4)])), 10);
    expect(out.length).toBe(7);
  });

  it('refuses a declared oversize file without reading it', async () => {
    await expect(readCapped(res(stream([bytes(1)]), { 'content-length': '999' }), 10)).rejects.toBeInstanceOf(PermanentMediaError);
  });

  it('stops as soon as the cap is passed even when the server declares nothing (or lies)', async () => {
    await expect(readCapped(res(stream([bytes(6), bytes(6)]), { 'content-length': '5' }), 10)).rejects.toBeInstanceOf(PermanentMediaError);
    await expect(readCapped(res(stream([bytes(6), bytes(6)])), 10)).rejects.toBeInstanceOf(PermanentMediaError);
  });

  it('allows a body of exactly the limit', async () => {
    expect((await readCapped(res(stream([bytes(10)])), 10)).length).toBe(10);
  });

  it('treats a dropped connection and an empty response as retryable', async () => {
    await expect(readCapped(res(stream([bytes(2), bytes(2)], 1)), 10)).rejects.toBeInstanceOf(TransientMediaError);
    await expect(readCapped(res(null), 10)).rejects.toBeInstanceOf(TransientMediaError);
  });
});
