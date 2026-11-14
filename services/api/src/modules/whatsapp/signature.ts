import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Meta signs each webhook POST with HMAC-SHA256 over the EXACT raw bytes, using the app secret, and sends
 * it as `X-Hub-Signature-256: sha256=<hex>`. The comparison must be over the raw body (re-serialising parsed
 * JSON changes the bytes) and constant-time.
 */
export function verifySignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const given = header.slice('sha256='.length).trim();
  if (!/^[0-9a-f]{64}$/i.test(given)) return false; // wrong shape: reject before comparing
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return timingSafeEqual(Buffer.from(given, 'hex'), expected);
}

export const signBody = (rawBody: Buffer | string, appSecret: string): string =>
  `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;

/** Constant-time check of the webhook verification token (GET handshake). */
export function tokensMatch(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = createHmac('sha256', 'cmp').update(given).digest();
  const b = createHmac('sha256', 'cmp').update(expected).digest();
  return timingSafeEqual(a, b);
}
