/**
 * Turn a WhatsApp Cloud API webhook payload into plain inbound messages.
 * Defensive: the payload is untrusted input (only its signature is verified), so every field is checked.
 * Status notifications (sent/delivered/read) are not messages and are ignored.
 */

export type MessageKind = 'text' | 'media' | 'unsupported';

export interface InboundMessage {
  id: string;
  from: string;            // wa_id: digits with country code, no "+"
  timestamp: number | null; // unix seconds when Meta received it (NOT when the notice was originally sent)
  type: string;            // as reported by WhatsApp: text, image, document, audio, ...
  kind: MessageKind;
  text: string | null;     // text body, or the caption of an image/document
  media: { id: string; mimeType: string | null; filename: string | null } | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 5000): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);

/** Digits only, 8 to 15 long (E.164 without the plus). Returns null when it cannot be a phone number. */
export function normalizeNumber(input: string): string | null {
  const digits = input.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

export function parseWebhook(payload: unknown): InboundMessage[] {
  if (!isObj(payload) || payload.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return [];
  const out: InboundMessage[] = [];
  for (const entry of payload.entry) {
    if (!isObj(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isObj(change) || !isObj(change.value) || !Array.isArray(change.value.messages)) continue;
      for (const m of change.value.messages) {
        if (!isObj(m)) continue;
        const id = str(m.id, 200);
        const from = typeof m.from === 'string' ? normalizeNumber(m.from) : null;
        const type = str(m.type, 40);
        if (!id || !from || !type) continue; // cannot identify it: nothing safe to do
        const ts = typeof m.timestamp === 'string' || typeof m.timestamp === 'number' ? Number(m.timestamp) : NaN;
        const base = { id, from, type, timestamp: Number.isFinite(ts) ? ts : null };

        if (type === 'text' && isObj(m.text)) {
          out.push({ ...base, kind: 'text', text: str(m.text.body, 20000), media: null });
        } else if ((type === 'image' || type === 'document') && isObj(m[type])) {
          const media = m[type] as Record<string, unknown>;
          const mediaId = str(media.id, 200);
          out.push(
            mediaId
              ? { ...base, kind: 'media', text: str(media.caption), media: { id: mediaId, mimeType: str(media.mime_type, 100), filename: str(media.filename, 200) } }
              : { ...base, kind: 'unsupported', text: null, media: null },
          );
        } else {
          out.push({ ...base, kind: 'unsupported', text: null, media: null }); // audio, video, sticker, location, contacts, reaction...
        }
      }
    }
  }
  return out;
}
