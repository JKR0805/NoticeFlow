/** A fake of the Telegram Bot API (getMe, getUpdates, getFile + file download, send/edit/answer). Test-only. */
export interface FakeFile {
  bytes: Buffer;
  getFileError?: boolean;   // getFile answers 400 (e.g. "file is too big")
  downloadStatus?: number;  // HTTP status for the file download
}

export class FakeTelegram {
  readonly token = '123456:fake-bot-token';
  readonly username = 'noticeflow_test_bot';
  files = new Map<string, FakeFile>();
  /** Every call the bot made, in order. */
  calls: { method: string; params: Record<string, any> }[] = [];
  downloads: string[] = [];
  private queue: Record<string, unknown>[] = [];
  private nextUpdate = 1000;
  private failures = 0;

  /** Make the next N API calls fail with HTTP 500 (transient). */
  failNext(n = 1) { this.failures = n; }

  /** Queue an update as Telegram would deliver it; returns its update_id. */
  push(update: Record<string, unknown>, updateId = this.nextUpdate++): number {
    this.queue.push({ update_id: updateId, ...update });
    return updateId;
  }

  sent(method: string) { return this.calls.filter((c) => c.method === method).map((c) => c.params); }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const file = url.pathname.match(/^\/file\/bot([^/]+)\/(.+)$/);
    const api = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
    const tokenOk = (file?.[1] ?? api?.[1]) === this.token;
    if (!tokenOk) return json({ ok: false, description: 'Unauthorized' }, 401);
    if (this.failures > 0) { this.failures--; return new Response('{}', { status: 500 }); }

    if (file) {
      this.downloads.push(file[2]!);
      const f = [...this.files.entries()].find(([id]) => `files/${id}` === file[2])?.[1];
      if (!f) return new Response('', { status: 404 });
      if (f.downloadStatus && f.downloadStatus !== 200) return new Response('', { status: f.downloadStatus });
      return new Response(new Uint8Array(f.bytes), { status: 200, headers: { 'content-length': String(f.bytes.length) } });
    }

    const method = api![2]!;
    const params = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};
    this.calls.push({ method, params });
    switch (method) {
      case 'getMe': return json({ ok: true, result: { id: 1, username: this.username } });
      case 'getUpdates': {
        const out = this.queue.filter((u) => (u.update_id as number) >= (params.offset ?? 0));
        return json({ ok: true, result: out });
      }
      case 'getFile': {
        const f = this.files.get(params.file_id);
        if (!f || f.getFileError) return json({ ok: false, description: 'Bad Request: file is too big' }, 400);
        return json({ ok: true, result: { file_id: params.file_id, file_path: `files/${params.file_id}`, file_size: f.bytes.length } });
      }
      case 'sendMessage': return json({ ok: true, result: { message_id: this.calls.length } });
      case 'editMessageText':
      case 'answerCallbackQuery': return json({ ok: true, result: true });
      default: return json({ ok: false, description: 'unknown method' }, 404);
    }
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Builders for the update shapes Telegram sends. */
export const OWNER = { id: 111, is_bot: false };
export const chatOf = (id = 111, type = 'private') => ({ id, type });
export const textUpdate = (text: string, extra: Record<string, unknown> = {}, from = OWNER, chat = chatOf(from.id)) =>
  ({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), from, chat, text, ...extra } });
export const photoUpdate = (fileId: string, caption?: string) =>
  ({ message: { message_id: 2, date: Math.floor(Date.now() / 1000), from: OWNER, chat: chatOf(), photo: [{ file_id: `${fileId}-small`, file_size: 10 }, { file_id: fileId, file_size: 99 }], ...(caption ? { caption } : {}) } });
export const documentUpdate = (fileId: string, fileName = 'timetable.pdf') =>
  ({ message: { message_id: 3, date: Math.floor(Date.now() / 1000), from: OWNER, chat: chatOf(), document: { file_id: fileId, file_name: fileName, mime_type: 'application/pdf' } } });
export const voiceUpdate = (fileId: string, duration = 12) =>
  ({ message: { message_id: 4, date: Math.floor(Date.now() / 1000), from: OWNER, chat: chatOf(), voice: { file_id: fileId, duration, mime_type: 'audio/ogg' } } });
export const callbackUpdate = (data: string, from = OWNER) =>
  ({ callback_query: { id: `cb-${Math.random().toString(36).slice(2)}`, from, data, message: { message_id: 50, chat: chatOf(from.id) } } });

export const fakeOgg = (tag: string) => Buffer.concat([Buffer.from('OggS'), Buffer.from(`fake-ogg-${tag}`)]);
