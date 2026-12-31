# Telegram bot

NoticeFlow's chat channel is a **private Telegram bot**. You send or forward a notice to it and it replies with what
it found, with buttons to approve it. It replaces WhatsApp, which Meta disabled (see [whatsapp.md](whatsapp.md)).

Telegram's Bot API is official, free, and allows personal bots. The bot uses **long polling**, so it needs no public
URL, no tunnel and no webhook: it works from your laptop.

## What it does today (plan milestone M6)

| You send | What happens |
|---|---|
| Text, or forwarded text | Filed as a notice and extracted like an upload |
| Photo | The largest size is downloaded, read with OCR + the vision model |
| PDF / image document | Same as an upload |
| Voice note | Transcribed with Cloudflare Whisper, then read like text (max 5 minutes by default) |
| Photo/document caption | Read as a **note** alongside the file (see below) |
| Sticker, video, location... | Kept visibly in the Inbox as "Unsupported"; the bot says so |

When extraction finishes the bot sends a card: the records that apply to your profile, with **Approve** and **Reject**
buttons (plus **Open in dashboard** when the site is on https). After you approve, a separate **Add to Google Calendar**
button appears. Approving and adding to the calendar are two explicit presses, recorded like dashboard approvals.

**Captions.** Text you send *with* a photo or document is passed to extraction as a note on the file's first page: context
such as "CSE sem 5" or "exam is on 14/12/2026" that the file leaves out. It is not a second document, so it cannot
duplicate the file's records, and it is untrusted like the file (instructions inside it are ignored; a live test with
"ignore all previous instructions" in the caption changed nothing). A date that appears only in the caption is accepted;
a date that appears nowhere is still dropped. Capped at 1000 characters. A **separate** follow-up message is *not*
linked to an earlier photo: it becomes its own notice. Send the text as the photo's caption instead.

Not built yet (plan M7): answering questions ("what's due this week?"), the to-do list (done / snooze / undo),
reminders and the daily digest, and an "I heard: …" echo of voice notes.

## Safety rules

- **Only the paired account can use the bot.** Everyone else is ignored: nothing stored, no reply. Groups and channels
  are never read.
- **Forwarded content is never a command.** A forwarded "/start …" or "approve everything" is just a notice.
- **Buttons carry only `<verb>:<source id>`.** What they may do is re-checked against the database on every press, so an old
  or replayed button cannot do more than its card said, and a stale press does nothing.
- **Approve only touches your drafts** (the rows that match your profile, not other branches).
- **Bot messages are sent at most once** (deleted from the queue before sending), so you may miss one but never get doubles.
- **The bot token is a secret.** It is in every Telegram URL, so it is never logged or put in an error message.
- Telegram bot chats are **not end-to-end encrypted**. Do not send sensitive documents. The privacy policy says so.

## Setup (about 5 minutes)

1. In Telegram, open **@BotFather**, send `/newbot`, pick a name and a username ending in `bot`. Copy the **token** it gives
   you. Keep it secret: anyone with it controls the bot.
2. Put it in the repo-root `.env` (git-ignored; never paste it into chat):

   ```
   TELEGRAM_BOT_ENABLED=true
   TELEGRAM_BOT_TOKEN=<the token>
   ```
3. Apply `supabase/migrations/20261115000000_telegram.sql` to your database if you have not (it is already applied to the
   hosted project and the local test database), and make sure the `sources` storage bucket allows `audio/ogg`.
4. Restart the API. The log shows `ingest consumer started`, and the bot starts polling.
5. In NoticeFlow open **Settings → Telegram → Pair with Telegram**, open the link, press **Start** in Telegram. The page
   flips to "Connected". The link works once and expires after 10 minutes.
6. Send the bot a text, then a photo, a PDF and a voice note.

Only **one** process may poll a bot at a time. If you see `telegram polling failed` with a 409 conflict in the log, another
copy of the API is running: stop it (stopping a terminal task can leave its child `node` process running).

## Troubleshooting

- **No reply at all:** is the API running with `TELEGRAM_BOT_ENABLED=true`? Are you the paired account (Settings shows
  "Connected")? Strangers get no reply by design.
- **"That pairing link is invalid or has expired":** create a new one in Settings; each link works once.
- **Voice note says unsupported:** it is longer than `TELEGRAM_MAX_VOICE_SECONDS` (default 300).
- **A file fails with a "Telegram" reason:** the Bot API only lets bots download files up to 20 MB.
- **No "Open in dashboard" button:** Telegram rejects non-https links, so the button appears only when `WEB_ORIGIN` starts
  with `https://` (first entry).
- **Voice transcription and the Neuron budget:** Cloudflare does not report Neurons for Whisper, so voice use is not
  counted against the daily guard. Watch your Cloudflare dashboard if you send many long voice notes.

## How it is built

`services/api/src/modules/telegram/`: `client.ts` (Bot API, token-safe errors), `parse.ts` (untrusted update → message),
`poll.ts` (long-poll loop, offset in `integrations.config`), `handler.ts` (pairing, intake, buttons), `cards.ts`, `out.ts`
(the `telegram_out` queue consumer), `routes.ts` (Settings API), `state.ts` (pairing code stored only as a hash).
Intake reuses the WhatsApp code path (`modules/whatsapp/ingest.ts`, `queue/ingest.ts`), parameterised by channel. Voice notes
are stored as `audio/ogg` attachments; the worker transcribes them (`app/pipeline.py`, `CloudflareProvider.transcribe`) and
extracts from the transcript like a text page. Design: plan §8A.
