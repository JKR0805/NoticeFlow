import { describe, expect, it } from 'vitest';
import { normalizeNumber, parseWebhook } from './parse.js';
import { signBody, tokensMatch, verifySignature } from './signature.js';

const SECRET = 'app-secret-123';

describe('verifySignature', () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  it('accepts the correct signature over the raw bytes', () => {
    expect(verifySignature(body, signBody(body, SECRET), SECRET)).toBe(true);
    expect(verifySignature(body, signBody(body, SECRET).toUpperCase().replace('SHA256=', 'sha256='), SECRET)).toBe(true); // hex case-insensitive
  });
  it('rejects a changed body, even one that parses to the same JSON (the raw bytes are what is signed)', () => {
    const sig = signBody(body, SECRET);
    expect(verifySignature(Buffer.from('{"object":"whatsapp_business_account" }'), sig, SECRET)).toBe(false); // one extra space
    expect(verifySignature(Buffer.from('{}'), sig, SECRET)).toBe(false);
  });
  it('rejects a wrong secret, a missing or malformed header, and wrong-length signatures', () => {
    const sig = signBody(body, SECRET);
    expect(verifySignature(body, sig, 'other-secret')).toBe(false);
    for (const h of [undefined, '', 'sha256=', 'sha1=abc', sig.replace('sha256=', ''), 'sha256=zz' + sig.slice(10), sig.slice(0, -2), sig + '00', `${sig} extra`]) {
      expect([h, verifySignature(body, h, SECRET)]).toEqual([h, false]);
    }
  });
});

describe('tokensMatch', () => {
  it('compares tokens exactly', () => {
    expect(tokensMatch('my-token', 'my-token')).toBe(true);
    expect(tokensMatch('my-token ', 'my-token')).toBe(false);
    expect(tokensMatch('', 'my-token')).toBe(false);
    expect(tokensMatch(undefined, 'my-token')).toBe(false);
    expect(tokensMatch(['my-token'], 'my-token')).toBe(false);
  });
});

describe('normalizeNumber', () => {
  it('keeps digits and enforces a plausible length', () => {
    expect(normalizeNumber('+91 98765-43210')).toBe('919876543210');
    expect(normalizeNumber('919876543210')).toBe('919876543210');
    expect(normalizeNumber('12345')).toBeNull();
    expect(normalizeNumber('1'.repeat(16))).toBeNull();
    expect(normalizeNumber('abc')).toBeNull();
  });
});

const wrap = (messages: unknown[], extra: Record<string, unknown> = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', messages, ...extra } }] }],
});

describe('parseWebhook', () => {
  it('parses a text message', () => {
    const [m] = parseWebhook(wrap([{ from: '919876543210', id: 'wamid.1', timestamp: '1794660000', type: 'text', text: { body: 'Exam tomorrow 10 AM' } }]));
    expect(m).toEqual({ id: 'wamid.1', from: '919876543210', timestamp: 1794660000, type: 'text', kind: 'text', text: 'Exam tomorrow 10 AM', media: null });
  });
  it('parses an image with a caption and a document with a filename', () => {
    const msgs = parseWebhook(wrap([
      { from: '919876543210', id: 'a', timestamp: '1', type: 'image', image: { id: 'MEDIA1', mime_type: 'image/jpeg', caption: 'timetable' } },
      { from: '919876543210', id: 'b', timestamp: '2', type: 'document', document: { id: 'MEDIA2', mime_type: 'application/pdf', filename: 'dates.pdf' } },
    ]));
    expect(msgs.map((m) => [m.kind, m.media?.id, m.text, m.media?.filename])).toEqual([
      ['media', 'MEDIA1', 'timetable', null],
      ['media', 'MEDIA2', null, 'dates.pdf'],
    ]);
  });
  it('flags audio, video, stickers, locations and reactions as unsupported (never dropped silently)', () => {
    const types = ['audio', 'video', 'sticker', 'location', 'contacts', 'reaction', 'interactive'];
    const msgs = parseWebhook(wrap(types.map((type, i) => ({ from: '919876543210', id: `m${i}`, timestamp: '1', type }))));
    expect(msgs.map((m) => [m.type, m.kind])).toEqual(types.map((t) => [t, 'unsupported']));
  });
  it('an image/document without a media id is unsupported, not an error', () => {
    expect(parseWebhook(wrap([{ from: '919876543210', id: 'x', timestamp: '1', type: 'image', image: {} }]))[0]!.kind).toBe('unsupported');
  });
  it('ignores status notifications and handles several messages at once', () => {
    const payload = wrap([], { statuses: [{ id: 'wamid.9', status: 'delivered', recipient_id: '919876543210' }] });
    expect(parseWebhook(payload)).toEqual([]);
    expect(parseWebhook(wrap([
      { from: '919876543210', id: '1', timestamp: '1', type: 'text', text: { body: 'a' } },
      { from: '919876543210', id: '2', timestamp: '2', type: 'text', text: { body: 'b' } },
    ]))).toHaveLength(2);
  });
  it('skips messages it cannot identify and survives hostile shapes', () => {
    const hostile = [
      null, 'x', 7, [], {}, { object: 'page', entry: [] }, { object: 'whatsapp_business_account' },
      { object: 'whatsapp_business_account', entry: 'x' }, { object: 'whatsapp_business_account', entry: [null, { changes: 'x' }, { changes: [null, { value: null }, { value: { messages: 'x' } }] }] },
      wrap([null, 5, {}, { id: 'a' }, { id: 'a', from: '12' }, { id: 'a', from: '919876543210' }, { id: 'a', from: '919876543210', type: 'text' }]),
    ];
    for (const h of hostile) expect(() => parseWebhook(h)).not.toThrow();
    expect(parseWebhook(hostile[hostile.length - 1])).toEqual([
      { id: 'a', from: '919876543210', type: 'text', timestamp: null, kind: 'unsupported', text: null, media: null }, // text type but no body object
    ]);
  });
  it('bounds very long text', () => {
    const [m] = parseWebhook(wrap([{ from: '919876543210', id: 'l', timestamp: '1', type: 'text', text: { body: 'x'.repeat(100000) } }]));
    expect(m!.text!.length).toBeLessThanOrEqual(20000);
  });
});
