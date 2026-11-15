import { PermanentMediaError, TransientMediaError } from '../whatsapp/graph.js';

/**
 * Minimal Telegram Bot API client. `fetch` is injectable for tests.
 * The bot token is part of every URL, so it must never reach a log or an error message: errors here carry only
 * the HTTP status and Telegram's own `description`, never the request URL.
 */

export interface TgFile { file_path: string; file_size: number | null }
export type Markup = { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] };

/** The Bot API refused the call (bad request, blocked bot, ...). Retrying the same call will not help. */
export class TelegramApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Fetch = typeof fetch;

export class TelegramClient {
  constructor(
    private token: string,
    private http: Fetch = fetch,
    private base = 'https://api.telegram.org',
  ) {}

  private async call<T>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await this.http(`${this.base}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err; // shutting down: let the caller see the abort
      throw new TransientMediaError('could not reach Telegram');
    }
    const j = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (res.ok && j?.ok) return j.result as T;
    const desc = typeof j?.description === 'string' ? j.description.slice(0, 200) : `HTTP ${res.status}`;
    if (res.status === 429 || res.status >= 500) throw new TransientMediaError(`Telegram returned ${res.status}`);
    throw new TelegramApiError(res.status, desc);
  }

  getMe() {
    return this.call<{ id: number; username?: string }>('getMe');
  }

  /** Long poll. `timeout` is Telegram's wait in seconds; updates are returned as soon as any arrive. */
  getUpdates(offset: number, timeout: number, signal?: AbortSignal) {
    return this.call<unknown[]>('getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query'] }, signal);
  }

  async getFile(fileId: string): Promise<TgFile> {
    try {
      const f = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
      if (!f.file_path) throw new PermanentMediaError('Telegram has no download path for this file');
      return { file_path: f.file_path, file_size: typeof f.file_size === 'number' ? f.file_size : null };
    } catch (e) {
      // "file is too big" (over the 20 MB bot limit), unknown/expired file ids: retrying cannot fix these.
      if (e instanceof TelegramApiError) throw new PermanentMediaError('the file is no longer available from Telegram or is too large');
      throw e;
    }
  }

  /** Download with a hard size cap, stopping as soon as the limit is exceeded. */
  async download(filePath: string, maxBytes: number): Promise<Buffer> {
    if (!/^[\w./-]{1,300}$/.test(filePath) || filePath.includes('..')) throw new PermanentMediaError('invalid file path');
    let res: Response;
    try {
      res = await this.http(`${this.base}/file/bot${this.token}/${filePath}`);
    } catch {
      throw new TransientMediaError('could not reach Telegram');
    }
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) throw new TransientMediaError(`Telegram returned ${res.status}`);
      throw new PermanentMediaError('the file is no longer available from Telegram');
    }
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

  sendMessage(chatId: number, text: string, markup?: Markup) {
    return this.call<{ message_id: number }>('sendMessage', {
      chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}),
    });
  }

  editMessageText(chatId: number, messageId: number, text: string, markup?: Markup) {
    return this.call('editMessageText', {
      chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true,
      reply_markup: markup ?? { inline_keyboard: [] },
    });
  }

  answerCallbackQuery(id: string, text?: string) {
    return this.call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text: text.slice(0, 200) } : {}) });
  }
}

/** Telegram HTML mode: only these three characters are special. Document text is untrusted, so always escape it. */
export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
