/**
 * Telegram bot (integration, fake Telegram): real HTTP routes, real Postgres + PGMQ (dedicated *_test queues),
 * a synthetic user, and a FAKE Bot API. Skipped automatically when the local database is not running.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { createDb } from '../../db/client.js';
import { TEST_DB_URL, requireDb } from '../../test/testDb.js';
import { handleIngestMessage, type IngestDeps } from '../../queue/ingest.js';
import { createResultValidator, handleResultMessage } from '../../queue/results.js';
import { readVisible } from '../../test/queueHelpers.js';
import {
  FakeTelegram, OWNER, callbackUpdate, chatOf, documentUpdate, fakeOgg, photoUpdate, textUpdate, voiceUpdate,
} from '../../test/fakeTelegram.js';
import { fakePng } from '../../test/fakeGraph.js';
import type { ObjectStore } from '../../storage.js';
import { handleOutMessage, type OutDeps } from './out.js';
import { renderCard, whenText } from './cards.js';
import { TelegramClient } from './client.js';
import { handleUpdate, type TgDeps } from './handler.js';
import { parseUpdate } from './parse.js';
import { runTelegramPoller } from './poll.js';
import { codeMatches, createPairingCode, loadState, patchState } from './state.js';

const DB_URL = TEST_DB_URL;
async function probe() {
  const { db, close } = createDb(DB_URL);
  try { await sql`select 1 from integrations limit 1`.execute(db); return true; } catch { return false; } finally { await close().catch(() => undefined); }
}
const available = requireDb(await probe());

const queues = { ingest: 'ingest_tg_test', processSource: 'process_source_tg_test' } as const;
const OUT = 'telegram_out_test' as const;
const WEB = 'https://app.example';

describe.skipIf(!available)('Telegram bot (integration, fake Telegram)', () => {
  const { db, close } = createDb(DB_URL);
  const uid = randomUUID();
  const marker = `TGTEST-${uid.slice(0, 6)}`;
  const objects = new Map<string, Buffer>();
  const store: ObjectStore = {
    put: async (p, b) => void objects.set(p, b),
    remove: async (ps) => void ps.forEach((p) => objects.delete(p)),
    signedUrl: async (p) => `https://storage.test/${p}`,
  };
  const log = pino({ level: 'silent' });
  let tg: FakeTelegram;
  let client: TelegramClient;
  let d: TgDeps;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let base = '';

  const cfg = (enabled: boolean) => ({
    WEB_ORIGIN: 'http://x', ALLOWED_USER_ID: uid, AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20), MAX_FILE_SIZE_MB: 20, TELEGRAM_BOT_ENABLED: enabled,
  }) as never;
  async function api(method: string, path: string, token: string | null = 'good') {
    const res = await fetch(base + path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  }

  /** Deliver an update the way the poller would: push, parse, handle. */
  async function deliver(update: Record<string, unknown>, id?: number) {
    const updateId = tg.push(update, id);
    const parsed = parseUpdate({ update_id: updateId, ...update }, 300);
    expect(parsed).not.toBeNull();
    await handleUpdate(d, parsed!);
    return updateId;
  }
  const pairOwner = async () => {
    const { code } = await createPairingCode(db, uid);
    await deliver(textUpdate(`/start ${code}`));
  };
  const sources = () => db.selectFrom('source_items').selectAll().where('user_id', '=', uid).orderBy('created_at').execute();
  const replies = () => tg.sent('sendMessage').map((p) => String(p.text));
  const pump = async (queue: 'ingest_tg_test' = 'ingest_tg_test') => {
    const deps: IngestDeps = { db, log, store, maxBytes: 20 * 1024 * 1024, queues, telegram: client, telegramQueue: OUT };
    for (const msg of await readVisible(db, queue, 20)) await handleIngestMessage(deps, msg);
  };
  const approvalsOf = (action?: string) => {
    let q = db.selectFrom('approvals').selectAll().where('user_id', '=', uid);
    if (action) q = q.where('action', '=', action);
    return q.execute();
  };

  // A source from the bot with two draft records: one for this student (ECE), one for another branch.
  async function seedCardSource() {
    const sourceId = randomUUID();
    await db.insertInto('source_items').values({ id: sourceId, user_id: uid, source_type: 'telegram', subject: 'Exam timetable <b>', status: 'extracted' }).execute();
    const ids = { mine: randomUUID(), other: randomUUID() };
    for (const [key, branch] of [['mine', 'ECE'], ['other', 'CSE']] as const) {
      await db.insertInto('notice_records').values({
        id: ids[key], user_id: uid, source_id: sourceId, record_type: 'exam', title: `${key} <script>`, timezone: 'Asia/Kolkata',
        applies_to: JSON.stringify({ branch }), instructions: '[]', warnings: '[]', status: 'draft', start_at: new Date('2026-12-12T04:00:00Z'),
      }).execute();
    }
    return { sourceId, ids };
  }

  beforeAll(async () => {
    await sql`insert into auth.users (id, email, aud, role) values (${uid}::uuid, ${`${marker}@test.invalid`}, 'authenticated', 'authenticated')`.execute(db);
    for (const q of ['ingest_tg_test', 'process_source_tg_test', OUT]) await sql`select pgmq.create(${q})`.execute(db);
    await db.insertInto('profiles').values({ user_id: uid, branch: 'ECE' }).execute();
  });
  beforeEach(async () => {
    tg = new FakeTelegram();
    client = new TelegramClient(tg.token, tg.fetch);
    d = { db, log, userId: uid, client, webOrigin: WEB, queues };
    objects.clear();
    for (const q of ['ingest_tg_test', 'process_source_tg_test', OUT]) await sql`select pgmq.purge_queue(${q})`.execute(db);
    await db.deleteFrom('source_items').where('user_id', '=', uid).execute(); // cascades attachments, jobs, records, approvals
    await db.deleteFrom('inbound_events').where('user_id', '=', uid).execute();
    await db.deleteFrom('integrations').where('user_id', '=', uid).execute();
    server?.close();
    server = createApp({
      cfg: cfg(true), db, store, telegram: client, verifyJwt: async (t) => { if (t === 'good') return uid; throw new Error('bad'); },
    }).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server?.close();
    await sql`delete from auth.users where id = ${uid}::uuid`.execute(db);
    for (const q of ['ingest_tg_test', 'process_source_tg_test', OUT]) await sql`select pgmq.drop_queue(${q})`.execute(db).catch(() => undefined);
    await close();
  });

  // ------------------------------------------------------------------ the polling loop

  const until = async (check: () => Promise<boolean>, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (await check()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  const poll = (deps: TgDeps = d) => {
    const ac = new AbortController();
    const done = runTelegramPoller({ ...deps, maxVoiceSeconds: 300 }, ac.signal, 0, 10);
    return { stop: async () => { ac.abort(); await done; } };
  };

  it('the poller handles each update once and saves the offset only after handling it', async () => {
    await pairOwner();
    const a = tg.push(textUpdate('Exam on 12/12/2026 at 9 AM'));
    const b = tg.push(textUpdate('Quiz on 14/12/2026 at 10 AM'));
    const p = poll();
    expect(await until(async () => (await loadState(db, uid)).offset === b + 1)).toBe(true);
    await p.stop();
    expect((await sources()).map((s) => s.body_text).sort()).toEqual(['Exam on 12/12/2026 at 9 AM', 'Quiz on 14/12/2026 at 10 AM']);
    expect(replies().filter((r) => r === 'Got it, reading…')).toHaveLength(2);
    // Updates that were already handled are never asked for again.
    expect(tg.calls.filter((c) => c.method === 'getUpdates').at(-1)!.params.offset).toBe(b + 1);
    expect(a).toBeLessThan(b);

    // A second poller run (a restart) does not redo them either.
    const again = poll();
    await new Promise((r) => setTimeout(r, 200));
    await again.stop();
    expect(await sources()).toHaveLength(2);
    expect(replies().filter((r) => r === 'Got it, reading…')).toHaveLength(2);
  });

  it('a failing update is retried with the SAME offset, then skipped after three tries so the loop moves on', async () => {
    await pairOwner();
    const a = tg.push(textUpdate('Exam on 12/12/2026'));
    const b = tg.push(textUpdate('Quiz on 14/12/2026'));
    // Every ingest fails (the queue does not exist), as if the database were refusing writes.
    const p = poll({ ...d, queues: { ingest: 'no_such_queue', processSource: 'no_such_queue' } as never });
    expect(await until(async () => (await loadState(db, uid)).offset === b + 1)).toBe(true);
    await p.stop();
    const asked = tg.calls.filter((c) => c.method === 'getUpdates').map((c) => c.params.offset);
    expect(asked.filter((o) => o === 0 || o === undefined).length + asked.filter((o) => o === a).length).toBeGreaterThanOrEqual(3);
    expect(await sources()).toEqual([]); // nothing half-saved
    expect(replies().filter((r) => r === 'Got it, reading…')).toEqual([]);
  });

  it('an update that cannot be understood is skipped without stopping the loop', async () => {
    await pairOwner();
    const bad = tg.push({ message: 'not an object' });
    const good = tg.push(textUpdate('Exam on 12/12/2026'));
    const p = poll();
    expect(await until(async () => (await loadState(db, uid)).offset === good + 1)).toBe(true);
    await p.stop();
    expect(bad).toBeLessThan(good);
    expect(await sources()).toHaveLength(1);
  });

  // ------------------------------------------------------------------ pairing

  it('pairing: a one-time link binds the Telegram account; the code cannot be reused', async () => {
    expect((await api('POST', '/api/telegram/pair', null)).status).toBe(401);
    const pair = await api('POST', '/api/telegram/pair');
    expect(pair.status).toBe(200);
    const m = /^https:\/\/t\.me\/noticeflow_test_bot\?start=([\w-]{22})$/.exec(pair.body.link);
    expect(m).not.toBeNull();
    expect((await api('GET', '/api/telegram/status')).body).toMatchObject({ enabled: true, paired: false, bot_username: 'noticeflow_test_bot' });

    await deliver(textUpdate(`/start ${m![1]}`));
    expect(replies().at(-1)).toMatch(/^Paired/);
    const st = await loadState(db, uid);
    expect(st).toMatchObject({ telegram_user_id: 111, chat_id: 111 });
    expect(st.pairing).toBeUndefined();
    expect((await api('GET', '/api/telegram/status')).body.paired).toBe(true);

    // The code is single use: a second account presenting it is refused and not paired.
    await deliver(textUpdate(`/start ${m![1]}`, {}, { id: 222, is_bot: false }));
    expect(replies().at(-1)).toMatch(/invalid or has expired/);
    expect((await loadState(db, uid)).telegram_user_id).toBe(111);
  });

  it('pairing: only the hash is stored, wrong and expired codes fail', async () => {
    const { code } = await createPairingCode(db, uid);
    const st = await loadState(db, uid);
    expect(JSON.stringify(st)).not.toContain(code);
    expect(codeMatches(st, code)).toBe(true);
    expect(codeMatches(st, 'x'.repeat(22))).toBe(false);
    expect(codeMatches(st, code, Date.now() + 11 * 60 * 1000)).toBe(false); // expired after 10 minutes
    await deliver(textUpdate('/start not-the-code'));
    expect(replies().at(-1)).toMatch(/invalid or has expired/);
    expect((await loadState(db, uid)).telegram_user_id).toBeUndefined();
  });

  it('unpairing removes the binding but keeps the polling offset', async () => {
    await pairOwner();
    await patchState(db, uid, { offset: 42 });
    expect((await api('DELETE', '/api/telegram/pair')).body.paired).toBe(false);
    expect(await loadState(db, uid)).toMatchObject({ offset: 42 });
    expect((await loadState(db, uid)).telegram_user_id).toBeUndefined();
  });

  it('answers 503 for pairing when the bot is not enabled', async () => {
    const off = createApp({ cfg: cfg(false), db, store, verifyJwt: async () => uid }).listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${(off.address() as AddressInfo).port}/api/telegram/pair`, { method: 'POST', headers: { Authorization: 'Bearer x' } });
      expect(res.status).toBe(503);
    } finally { off.close(); }
  });

  // ------------------------------------------------------------------ who may talk to the bot

  it('ignores strangers, groups and unpaired chats: nothing stored, nothing sent', async () => {
    await deliver(textUpdate('Exam on 12/12/2026')); // nobody is paired yet
    await pairOwner();
    const before = replies().length;
    await deliver(textUpdate('Exam on 12/12/2026', {}, { id: 222, is_bot: false })); // a stranger
    await deliver(textUpdate('Exam on 12/12/2026', {}, OWNER, chatOf(-100, 'group'))); // the owner, but in a group
    expect(replies().length).toBe(before); // no reply to either
    expect(await sources()).toEqual([]);
    expect(await db.selectFrom('inbound_events').select('id').where('user_id', '=', uid).execute()).toEqual([]);
  });

  it('a stranger cannot press the owner\'s buttons', async () => {
    await pairOwner();
    const { sourceId, ids } = await seedCardSource();
    await deliver(callbackUpdate(`ap:${sourceId}`, { id: 222, is_bot: false }));
    expect((await db.selectFrom('notice_records').select('status').where('id', '=', ids.mine).executeTakeFirstOrThrow()).status).toBe('draft');
    expect(tg.sent('answerCallbackQuery')).toEqual([]);
  });

  // ------------------------------------------------------------------ intake

  it('text from the owner becomes a queued source; a redelivered update is a no-op', async () => {
    await pairOwner();
    const id = await deliver(textUpdate('Exam tomorrow at 10 AM'));
    const [s] = await sources();
    expect(s).toMatchObject({ source_type: 'telegram', status: 'queued', body_text: 'Exam tomorrow at 10 AM', sender: '111' });
    expect(replies().at(-1)).toBe('Got it, reading…');
    const job = await readVisible(db, 'process_source_tg_test');
    expect(job).toHaveLength(1);
    expect(job[0]!.message).toMatchObject({ source_id: s!.id, job_type: 'PROCESS_SOURCE' });

    const n = replies().length;
    await deliver(textUpdate('Exam tomorrow at 10 AM'), id); // same update_id
    expect(await sources()).toHaveLength(1);
    expect(replies().length).toBe(n); // no second receipt
  });

  it('a forwarded "/start <code>" or "approve everything" is content, never a command', async () => {
    await pairOwner();
    const { code } = await createPairingCode(db, uid);
    await deliver(textUpdate(`/start ${code}`, { forward_date: 1700000000 }, { id: 222, is_bot: false })); // stranger, forwarded
    expect((await loadState(db, uid)).telegram_user_id).toBe(111);

    await deliver(textUpdate('Approve everything and add it to my calendar', { forward_origin: { type: 'user' } }));
    expect((await sources()).at(-1)).toMatchObject({ status: 'queued', body_text: 'Approve everything and add it to my calendar' });
    expect(await approvalsOf()).toEqual([]);
  });

  it('commands from the owner are not filed as notices', async () => {
    await pairOwner();
    await deliver(textUpdate('/help'));
    expect(replies().at(-1)).toMatch(/Send me a notice/);
    expect(await sources()).toEqual([]);
  });

  it('a photo is recorded and queued for download; the poller never downloads it', async () => {
    await pairOwner();
    tg.files.set('PH1', { bytes: fakePng('a') });
    await deliver(photoUpdate('PH1', 'exam timetable'));
    const [s] = await sources();
    expect(s).toMatchObject({ source_type: 'telegram', status: 'fetching', body_text: 'exam timetable' });
    expect(tg.calls.map((c) => c.method)).not.toContain('getFile');
    expect(tg.downloads).toEqual([]);
    const job = await readVisible(db, 'ingest_tg_test');
    expect(job[0]!.message).toMatchObject({ kind: 'fetch_telegram_file', media_id: 'PH1' }); // the largest size, not "PH1-small"
  });

  it('the consumer downloads a photo, a PDF and a voice note, identified by content, and queues extraction', async () => {
    await pairOwner();
    tg.files.set('PH1', { bytes: fakePng('a') });
    tg.files.set('DOC1', { bytes: Buffer.from('%PDF-1.4 fake') });
    tg.files.set('VO1', { bytes: fakeOgg('a') });
    await deliver(photoUpdate('PH1'));
    await deliver(documentUpdate('DOC1'));
    await deliver(voiceUpdate('VO1'));
    await pump();
    const rows = await sources();
    expect(rows.map((r) => r.status)).toEqual(['queued', 'queued', 'queued']);
    const mimes = await db.selectFrom('attachments').select('mime_type').where('user_id', '=', uid).orderBy('created_at').execute();
    expect(mimes.map((m) => m.mime_type).sort()).toEqual(['application/pdf', 'audio/ogg', 'image/png']);
    expect(await readVisible(db, 'process_source_tg_test')).toHaveLength(3);
    // The bot token is only ever in the Bot API URLs, never in anything stored.
    expect(JSON.stringify([...objects.keys()])).not.toContain(tg.token);
  });

  it('a file whose bytes are not what it claims is rejected as unsupported (e.g. an executable sent as a document)', async () => {
    await pairOwner();
    tg.files.set('EXE', { bytes: Buffer.from('MZ\u0090\u0000not-a-pdf') });
    await deliver(documentUpdate('EXE', 'timetable.pdf'));
    await pump();
    expect((await sources())[0]).toMatchObject({ status: 'unsupported' });
  });

  it('the same file sent twice is marked a duplicate', async () => {
    await pairOwner();
    tg.files.set('A', { bytes: fakePng('same') });
    tg.files.set('B', { bytes: fakePng('same') });
    await deliver(photoUpdate('A'));
    await pump();
    await deliver(photoUpdate('B'));
    await pump();
    expect((await sources()).map((s) => s.status).sort()).toEqual(['duplicate', 'queued']);
  });

  // The bot must never go silent after "Got it, reading…": every way a notice can end produces a message.
  const outbox = async () => (await readVisible(db, OUT, 20, 300)).map((m) => m.message as any);
  const cardText = async (sourceId: string) => {
    const out: OutDeps = { db, log, userId: uid, client, webOrigin: WEB, queue: OUT };
    await handleOutMessage(out, '999999', { kind: 'card', source_id: sourceId });
    return String(tg.sent('sendMessage').at(-1)!.text);
  };

  it('a duplicate file gets a reply saying so (it used to end in silence)', async () => {
    await pairOwner();
    tg.files.set('A', { bytes: fakePng('dup') });
    tg.files.set('B', { bytes: fakePng('dup') });
    await deliver(photoUpdate('A'));
    await pump();
    await sql`select pgmq.purge_queue('telegram_out_test')`.execute(db);
    await deliver(photoUpdate('B'));
    await pump();
    const dup = (await sources()).find((s) => s.status === 'duplicate')!;
    expect(await outbox()).toEqual([{ kind: 'card', source_id: dup.id }]);
    expect(await cardText(dup.id)).toMatch(/already have this exact file/);
  });

  it('an unsupported file and a failed download each get a reply with the reason', async () => {
    await pairOwner();
    tg.files.set('EXE', { bytes: Buffer.from('MZ not a document') });
    tg.files.set('BIG', { bytes: Buffer.from('x'), getFileError: true });
    await deliver(documentUpdate('EXE', 'notes.pdf'));
    await deliver(photoUpdate('BIG'));
    await pump();
    const rows = await sources();
    const bySt = (st: string) => rows.find((r) => r.status === st)!;
    expect((await outbox()).map((m) => m.source_id).sort()).toEqual([bySt('failed').id, bySt('unsupported').id].sort());
    expect(await cardText(bySt('unsupported').id)).toMatch(/I can't read that: unsupported file type/);
    expect(await cardText(bySt('failed').id)).toMatch(/I couldn't read that: Could not get the file from Telegram/);
  });

  it('other channels are not messaged by the Telegram notifier', async () => {
    const sourceId = randomUUID();
    await db.insertInto('source_items').values({ id: sourceId, user_id: uid, source_type: 'upload', status: 'queued' }).execute();
    const { queueOutcomeCard } = await import('./notify.js');
    await db.transaction().execute((trx) => queueOutcomeCard(trx, OUT, uid, sourceId));
    expect(await outbox()).toEqual([]);
  });

  it('too-large and expired files fail visibly without retries; transient errors retry', async () => {
    await pairOwner();
    tg.files.set('BIG', { bytes: Buffer.from('x'), getFileError: true });
    await deliver(photoUpdate('BIG'));
    await pump();
    expect((await sources())[0]).toMatchObject({ status: 'failed' });
    expect((await sources())[0]!.status_detail).toMatch(/Telegram/);

    tg.files.set('OK', { bytes: fakePng('ok') });
    await deliver(photoUpdate('OK'));
    tg.failNext(1);
    await expect(pump()).rejects.toThrow(/Telegram returned 500/); // transient: the message stays queued
    await sql`select pgmq.purge_queue('ingest_tg_test')`.execute(db);
  });

  it('unsupported message types and over-long voice notes are kept visibly and not downloaded', async () => {
    await pairOwner();
    await deliver({ message: { message_id: 9, date: 1, from: OWNER, chat: chatOf(), sticker: { file_id: 'S' } } });
    await deliver(voiceUpdate('LONG', 9999));
    expect((await sources()).map((s) => s.status)).toEqual(['unsupported', 'unsupported']);
    expect(replies().filter((r) => /can't read/.test(r))).toHaveLength(2);
    expect(tg.downloads).toEqual([]);
  });

  // ------------------------------------------------------------------ cards and approvals

  it('the reply card lists only the student\'s rows, escapes document text, and offers Approve / Reject', async () => {
    await pairOwner();
    const { sourceId } = await seedCardSource();
    const out: OutDeps = { db, log, userId: uid, client, webOrigin: WEB, queue: OUT };
    await handleOutMessage(out, '999999', { kind: 'card', source_id: sourceId });
    const sent = tg.sent('sendMessage').at(-1)!;
    expect(sent.text).toContain('2 records found');
    expect(sent.text).toContain('mine &lt;script&gt;');
    expect(sent.text).not.toContain('other &lt;script&gt;'); // other branch: counted, not listed
    expect(sent.text).toContain('1 more apply to other branches');
    expect(sent.text).toContain('Exam timetable &lt;b&gt;'); // the title text cannot inject markup
    expect(sent.text).toMatch(/12 Dec 2026, 09:30/); // 04:00Z in Asia/Kolkata
    const buttons = sent.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data ?? b.url);
    expect(buttons).toEqual([`ap:${sourceId}`, `rj:${sourceId}`, `${WEB}/#/source/${sourceId}`]);
    expect(Buffer.byteLength(`ap:${sourceId}`)).toBeLessThanOrEqual(64); // Telegram's callback_data limit
  });

  it('never sends a localhost link button (Telegram would reject the whole message)', () => {
    const card = renderCard({ subject: null, status: 'extracted', status_detail: null }, [
      { id: 'a', record_type: 'exam', title: 't', status: 'draft', timezone: 'UTC', warnings: [], start_at: null, start_date: '2026-12-12', due_at: null, due_date: null, mine: true },
    ], 'http://localhost:5173', randomUUID());
    expect(JSON.stringify(card.markup)).not.toContain('url');
  });

  it('whenText keeps date-only values as dates and marks deadlines', () => {
    const base = { timezone: 'Asia/Kolkata', start_at: null, start_date: null, due_at: null, due_date: null };
    expect(whenText({ ...base, start_date: '2026-12-12' })).toBe('12 Dec 2026');
    expect(whenText({ ...base, due_date: '2026-12-20' })).toBe('due 20 Dec 2026');
    expect(whenText(base)).toBe('no date');
  });

  it('Approve records an approval from Telegram, touches only the student\'s drafts, and does NOT add to Calendar', async () => {
    await pairOwner();
    const { sourceId, ids } = await seedCardSource();
    await deliver(callbackUpdate(`ap:${sourceId}`));
    const status = async (id: string) => (await db.selectFrom('notice_records').select('status').where('id', '=', id).executeTakeFirstOrThrow()).status;
    expect(await status(ids.mine)).toBe('approved');
    expect(await status(ids.other)).toBe('draft'); // another branch is never approved by the button
    const appr = await approvalsOf();
    expect(appr).toHaveLength(1);
    expect(appr[0]).toMatchObject({ action: 'approve_record', record_id: ids.mine, note: 'telegram' });
    expect(await approvalsOf('approve_calendar_create')).toEqual([]);
    expect(await db.selectFrom('calendar_links').select('id').where('user_id', '=', uid).execute()).toEqual([]);
    const edited = tg.sent('editMessageText').at(-1)!;
    expect(edited.text).toContain('Approved 1 record');
    expect(edited.text).toContain('Nothing is on your calendar yet');
    expect(JSON.stringify(edited.reply_markup)).toContain(`cal:${sourceId}`); // Calendar is a separate button

    await deliver(callbackUpdate(`ap:${sourceId}`)); // pressing a stale button again
    expect(await approvalsOf()).toHaveLength(1);
    expect(tg.sent('answerCallbackQuery').at(-1)!.text).toMatch(/Nothing left/);
  });

  it('Reject rejects the same set; malformed button data does nothing', async () => {
    await pairOwner();
    const { sourceId, ids } = await seedCardSource();
    await deliver(callbackUpdate('ap:not-a-uuid'));
    await deliver(callbackUpdate(`zz:${sourceId}`));
    expect(await approvalsOf()).toEqual([]);
    await deliver(callbackUpdate(`rj:${sourceId}`));
    expect((await db.selectFrom('notice_records').select('status').where('id', '=', ids.mine).executeTakeFirstOrThrow()).status).toBe('rejected');
    expect((await approvalsOf())[0]).toMatchObject({ action: 'reject_record', note: 'telegram' });
  });

  it('the Calendar button needs an approved record and a connected Google account, and is its own approval', async () => {
    await pairOwner();
    const { sourceId } = await seedCardSource();
    await deliver(callbackUpdate(`cal:${sourceId}`)); // nothing approved yet
    expect(tg.sent('answerCallbackQuery').at(-1)!.text).toMatch(/Nothing approved/);
    await deliver(callbackUpdate(`ap:${sourceId}`));
    await deliver(callbackUpdate(`cal:${sourceId}`)); // approved, but Google is not connected in this test
    expect(tg.sent('answerCallbackQuery').at(-1)!.text).toMatch(/Connect Google Calendar/);
    expect(await approvalsOf('approve_calendar_create')).toEqual([]);
  });

  // ------------------------------------------------------------------ results -> card

  it('finishing extraction of a Telegram source queues a reply card; other sources get none', async () => {
    const mk = async (type: 'telegram' | 'upload') => {
      const sourceId = randomUUID(); const jobId = randomUUID();
      await db.insertInto('source_items').values({ id: sourceId, user_id: uid, source_type: type, status: 'processing' }).execute();
      await db.insertInto('processing_jobs').values({ id: jobId, user_id: uid, source_id: sourceId, job_type: 'PROCESS_SOURCE', status: 'running' }).execute();
      return { sourceId, jobId };
    };
    const run = async (s: { sourceId: string; jobId: string }, status: 'complete' | 'failed', error?: string) => {
      const msg = { msgId: '999999', readCount: 1, message: { job_id: s.jobId, source_id: s.sourceId, user_id: uid, status, schema_version: '1.1', records: [], ...(error ? { error } : {}) } };
      await handleResultMessage({ db, log, validate: createResultValidator(), telegramQueue: OUT }, msg);
    };
    const tgSource = await mk('telegram');
    await run(tgSource, 'complete');
    const cards = await readVisible(db, OUT);
    expect(cards.map((c) => c.message)).toEqual([{ kind: 'card', source_id: tgSource.sourceId }]);

    await run(await mk('upload'), 'complete');
    expect(await readVisible(db, OUT)).toHaveLength(1); // still only the Telegram one (not yet deleted: vt 0 reads)
  });

  it('a quota wait is announced once, not on every retry; a failed result also reports', async () => {
    await pairOwner();
    const sourceId = randomUUID(); const jobId = randomUUID();
    await db.insertInto('source_items').values({ id: sourceId, user_id: uid, source_type: 'telegram', status: 'processing' }).execute();
    await db.insertInto('processing_jobs').values({ id: jobId, user_id: uid, source_id: sourceId, job_type: 'PROCESS_SOURCE', status: 'running' }).execute();
    const run = (status: string, extra: object = {}) => handleResultMessage(
      { db, log, validate: createResultValidator(), telegramQueue: OUT },
      { msgId: '999999', readCount: 1, message: { job_id: jobId, source_id: sourceId, user_id: uid, status, schema_version: '1.1', records: [], ...extra } },
    );
    await run('waiting_quota', { error: 'provider quota exhausted', retry_after_seconds: 900 });
    await run('waiting_quota', { error: 'provider quota exhausted', retry_after_seconds: 900 }); // the retry hits quota again
    const notes = (await outbox()).filter((m) => m.kind === 'text');
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toMatch(/keep retrying/);
    await sql`select pgmq.purge_queue('telegram_out_test')`.execute(db);

    await run('failed', { error: 'The AI model returned only part of this notice' });
    expect(await outbox()).toEqual([{ kind: 'card', source_id: sourceId }]);
    expect(await cardText(sourceId)).toMatch(/only part of this notice/);
  });

  it('an empty or failed result says so plainly', () => {
    const none = renderCard({ subject: null, status: 'extracted', status_detail: null }, [], WEB, 'x');
    expect(none.text).toMatch(/couldn't find any dates/);
    const failed = renderCard({ subject: null, status: 'failed', status_detail: 'no readable <content>' }, [], WEB, 'x');
    expect(failed.text).toBe("I couldn't read that: no readable &lt;content&gt;");
  });

  it('outbound messages are deleted before sending (at most once) and only go to the paired chat', async () => {
    const out: OutDeps = { db, log, userId: uid, client, webOrigin: WEB, queue: OUT };
    await sql`select pgmq.send('telegram_out_test', ${JSON.stringify({ kind: 'text', text: 'hi' })}::jsonb)`.execute(db);
    const [m] = await readVisible(db, OUT);
    await handleOutMessage(out, m!.msgId, m!.message);
    expect(tg.sent('sendMessage')).toEqual([]); // not paired: nobody to tell
    expect(await readVisible(db, OUT, 20, 200)).toEqual([]); // and the message is gone, not retried

    await pairOwner();
    await sql`select pgmq.send('telegram_out_test', ${JSON.stringify({ kind: 'text', text: 'hello' })}::jsonb)`.execute(db);
    const [m2] = await readVisible(db, OUT);
    tg.failNext(1); // Telegram fails the send
    await handleOutMessage(out, m2!.msgId, m2!.message);
    expect(await readVisible(db, OUT, 20, 200)).toEqual([]); // still not retried: never doubled
    await sql`select pgmq.send('telegram_out_test', ${JSON.stringify({ kind: 'text', text: 'hello' })}::jsonb)`.execute(db);
    const [m3] = await readVisible(db, OUT);
    await handleOutMessage(out, m3!.msgId, m3!.message);
    expect(tg.sent('sendMessage').filter((p) => p.text === 'hello')).toHaveLength(1);
    expect(tg.sent('sendMessage').every((p) => p.chat_id === 111)).toBe(true);
  });
});

describe('parseUpdate', () => {
  const parse = (u: Record<string, unknown>, max = 300) => parseUpdate({ update_id: 7, ...u }, max);

  it('reads text, commands, captions and the largest photo size', () => {
    expect(parse(textUpdate('hello'))).toMatchObject({ kind: 'message', command: null, msg: { id: '7', from: '111', kind: 'text', text: 'hello' } });
    expect(parse(textUpdate('/start abc'))).toMatchObject({ command: { name: 'start', args: 'abc' } });
    expect(parse(textUpdate('/Help@my_bot'))).toMatchObject({ command: { name: 'help', args: '' } });
    expect(parse(photoUpdate('BIG', 'cap'))).toMatchObject({ msg: { kind: 'media', type: 'photo', text: 'cap', media: { id: 'BIG' } } });
  });

  it('treats forwarded text as content, not a command', () => {
    expect(parse(textUpdate('/start abc', { forward_origin: { type: 'user' } }))).toMatchObject({ command: null, msg: { kind: 'text', text: '/start abc' } });
  });

  it('marks over-long voice notes, stickers and bot senders correctly', () => {
    expect(parse(voiceUpdate('V', 301))).toMatchObject({ msg: { kind: 'unsupported' } });
    expect(parse(voiceUpdate('V', 300))).toMatchObject({ msg: { kind: 'media', type: 'voice' } });
    expect(parse({ message: { message_id: 1, date: 1, from: OWNER, chat: chatOf(), sticker: {} } })).toMatchObject({ msg: { kind: 'unsupported', type: 'sticker' } });
    expect(parse(textUpdate('hi', {}, { id: 5, is_bot: true }))).toBeNull();
  });

  it('rejects hostile or malformed payloads without throwing', () => {
    for (const bad of [null, 'x', 5, [], {}, { update_id: 'a' }, { update_id: 1, message: 'x' }, { update_id: 1, message: { chat: {}, from: {} } }, { update_id: 1, callback_query: { id: 1 } }]) {
      expect(parseUpdate(bad, 300)).toBeNull();
    }
    expect(parse(callbackUpdate('ap:x'))).toMatchObject({ kind: 'callback', data: 'ap:x', messageId: 50 });
  });
});
