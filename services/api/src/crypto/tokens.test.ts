import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptToken, encryptToken, parseKey, signState, verifyState } from './tokens.js';

const key = randomBytes(32);
const AAD = 'user-1:google';

describe('token encryption (AES-256-GCM)', () => {
  it('round-trips', () => {
    expect(decryptToken(encryptToken('1//refresh-token', key, AAD), { 1: key }, AAD)).toBe('1//refresh-token');
  });
  it('never repeats a ciphertext for the same plaintext (fresh IV) and never contains the plaintext', () => {
    const a = encryptToken('secret-value', key, AAD);
    const b = encryptToken('secret-value', key, AAD);
    expect(a.equals(b)).toBe(false);
    expect(a.toString('latin1')).not.toContain('secret-value');
  });
  it('detects tampering anywhere in the blob', () => {
    const blob = encryptToken('x', key, AAD);
    for (const i of [0 + 1, 5, 14, blob.length - 1]) {
      const bad = Buffer.from(blob);
      bad[i] = bad[i]! ^ 0xff;
      expect(() => decryptToken(bad, { 1: key }, AAD)).toThrow();
    }
  });
  it("refuses a token copied into another user's row (AAD binding) or decrypted with the wrong key", () => {
    const blob = encryptToken('x', key, AAD);
    expect(() => decryptToken(blob, { 1: key }, 'user-2:google')).toThrow();
    expect(() => decryptToken(blob, { 1: randomBytes(32) }, AAD)).toThrow();
  });
  it('supports key rotation through the version byte', () => {
    const k2 = randomBytes(32);
    const old = encryptToken('old', key, AAD, 1);
    const fresh = encryptToken('new', k2, AAD, 2);
    const ring = { 1: key, 2: k2 };
    expect([decryptToken(old, ring, AAD), decryptToken(fresh, ring, AAD)]).toEqual(['old', 'new']);
    expect(() => decryptToken(fresh, { 1: key }, AAD)).toThrow(/no key for version 2/);
  });
  it('rejects malformed blobs and bad keys', () => {
    expect(() => decryptToken(Buffer.alloc(10), { 1: key }, AAD)).toThrow(/malformed/);
    expect(() => parseKey(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
    expect(parseKey(key.toString('base64')).equals(key)).toBe(true);
  });
});

describe('signed OAuth state', () => {
  const future = () => Date.now() + 60_000;
  it('verifies a state we signed and returns the user', () => {
    expect(verifyState(signState({ uid: 'u1', exp: future() }, key), key)).toEqual({ uid: 'u1' });
  });
  it('rejects expired, forged, re-keyed and malformed states', () => {
    expect(verifyState(signState({ uid: 'u1', exp: Date.now() - 1 }, key), key)).toBeNull();
    const good = signState({ uid: 'u1', exp: future() }, key);
    const [body, mac] = good.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ uid: 'attacker', exp: future(), nonce: 'n' })).toString('base64url');
    expect(verifyState(`${forgedBody}.${mac}`, key)).toBeNull();
    expect(verifyState(good, randomBytes(32))).toBeNull();
    for (const bad of ['', 'x', 'a.b', `${body}.`, '.']) expect(verifyState(bad, key)).toBeNull();
  });
  it('states differ per flow (nonce)', () => {
    expect(signState({ uid: 'u', exp: future() }, key)).not.toBe(signState({ uid: 'u', exp: future() }, key));
  });
});
