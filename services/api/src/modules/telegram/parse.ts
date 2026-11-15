import type { InboundMessage } from '../whatsapp/parse.js';

/**
 * Turn a raw Telegram update into something the poller can act on. Updates come from getUpdates over TLS from
 * Telegram itself, but their content is whatever a user (or a forwarded chat) typed, so every field is checked.
 */

export interface Command { name: string; args: string }

export type ParsedUpdate =
  | { kind: 'message'; userId: number; chatId: number; isPrivate: boolean; command: Command | null; msg: InboundMessage }
  | { kind: 'callback'; id: string; userId: number; chatId: number | null; messageId: number | null; data: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 5000): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

export function parseUpdate(raw: unknown, maxVoiceSeconds: number): ParsedUpdate | null {
  if (!isObj(raw)) return null;
  const updateId = int(raw.update_id);
  if (updateId === null) return null;

  if (isObj(raw.callback_query)) {
    const cb = raw.callback_query;
    const userId = isObj(cb.from) ? int(cb.from.id) : null;
    const id = str(cb.id, 100);
    const data = str(cb.data, 64);
    if (userId === null || !id || !data) return null;
    const chatId = isObj(cb.message) && isObj(cb.message.chat) ? int(cb.message.chat.id) : null;
    const messageId = isObj(cb.message) ? int(cb.message.message_id) : null;
    return { kind: 'callback', id, userId, chatId, messageId, data };
  }

  const m = raw.message;
  if (!isObj(m) || !isObj(m.chat) || !isObj(m.from)) return null;
  const chatId = int(m.chat.id);
  const userId = int(m.from.id);
  if (chatId === null || userId === null || m.from.is_bot === true) return null;
  const isPrivate = m.chat.type === 'private';
  const forwarded = m.forward_origin !== undefined || m.forward_date !== undefined || m.forward_from !== undefined;
  const text = str(m.text, 20000);

  // Commands only count when the owner typed them: a forwarded "/start ..." is just content.
  let command: Command | null = null;
  const cmd = !forwarded && text ? /^\/([A-Za-z_]{1,32})(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text) : null;
  if (cmd) command = { name: cmd[1]!.toLowerCase(), args: (cmd[2] ?? '').trim() };

  const date = int(m.date);
  const base = { id: String(updateId), from: String(userId), timestamp: date };
  const unsupported = (type: string): InboundMessage => ({ ...base, type, kind: 'unsupported', text: null, media: null });
  const caption = str(m.caption);
  const file = (type: string, f: Record<string, unknown>, filename: string | null): InboundMessage => {
    const fileId = str(f.file_id, 200);
    return fileId
      ? { ...base, type, kind: 'media', text: caption, media: { id: fileId, mimeType: str(f.mime_type, 100), filename } }
      : unsupported(type);
  };

  let msg: InboundMessage;
  if (text) {
    msg = { ...base, type: 'text', kind: 'text', text, media: null };
  } else if (Array.isArray(m.photo) && m.photo.length > 0 && isObj(m.photo[m.photo.length - 1])) {
    msg = file('photo', m.photo[m.photo.length - 1] as Record<string, unknown>, null); // sizes are ascending: last is the largest
  } else if (isObj(m.document)) {
    msg = file('document', m.document, str(m.document.file_name, 200));
  } else if (isObj(m.voice) || isObj(m.audio)) {
    const a = (isObj(m.voice) ? m.voice : m.audio) as Record<string, unknown>;
    const seconds = int(a.duration);
    msg = seconds !== null && seconds > maxVoiceSeconds ? unsupported('voice (too long)') : file('voice', a, str(a.file_name, 200));
  } else {
    msg = unsupported(['video', 'sticker', 'location', 'contact', 'animation', 'video_note'].find((k) => m[k] !== undefined) ?? 'message');
  }
  return { kind: 'message', userId, chatId, isPrivate, command, msg };
}
