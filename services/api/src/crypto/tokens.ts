import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Refresh tokens are encrypted at rest with AES-256-GCM (plan §16).
 * Stored layout: [1 byte key version][12 byte IV][ciphertext][16 byte auth tag].
 * The version byte allows key rotation: old rows still decrypt with the old key while new rows use the new one.
 * `aad` (additional authenticated data) binds a ciphertext to its owner, so copying one user's token
 * into another row makes decryption fail instead of silently working.
 */

export type KeyRing = Record<number, Buffer>;

export function parseKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be base64 of exactly 32 bytes');
  return key;
}

export function encryptToken(plain: string, key: Buffer, aad: string, keyVersion = 1): Buffer {
  if (keyVersion < 1 || keyVersion > 255) throw new Error('invalid key version');
  const iv = randomBytes(12); // a fresh random IV for every value
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([keyVersion]), iv, body, cipher.getAuthTag()]);
}

export function decryptToken(blob: Buffer, keys: KeyRing, aad: string): string {
  if (blob.length < 1 + 12 + 16) throw new Error('encrypted token is malformed');
  const key = keys[blob[0]!];
  if (!key) throw new Error(`no key for version ${blob[0]}`);
  const iv = blob.subarray(1, 13);
  const tag = blob.subarray(blob.length - 16);
  const body = blob.subarray(13, blob.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'); // throws if tampered or wrong aad/key
}

// ---- signed OAuth `state`: proves the callback belongs to a flow WE started for this user

const b64url = (b: Buffer) => b.toString('base64url');

export function signState(payload: { uid: string; exp: number; nonce?: string }, key: Buffer): string {
  const body = b64url(Buffer.from(JSON.stringify({ ...payload, nonce: payload.nonce ?? b64url(randomBytes(12)) })));
  const mac = b64url(createHmac('sha256', key).update(body).digest());
  return `${body}.${mac}`;
}

export function verifyState(state: string, key: Buffer, now = Date.now()): { uid: string } | null {
  const [body, mac] = state.split('.');
  if (!body || !mac) return null;
  const expected = createHmac('sha256', key).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { uid?: string; exp?: number };
    if (typeof p.uid !== 'string' || typeof p.exp !== 'number' || p.exp < now) return null;
    return { uid: p.uid };
  } catch {
    return null;
  }
}
