# NoticeFlow — working notes for Claude

Private, single-user app: notices (upload; Telegram bot and email planned) → AI extraction → human review →
Google Calendar. Design source of truth: [NoticeFlow_Implementation_Plan.md](NoticeFlow_Implementation_Plan.md) (v1.2).
User-facing overview: [README.md](README.md). **Keep this file current:** update Status/Decisions in the same
change that alters them. Keep it short; history belongs in git.

## Layout
- `apps/web` — React + Vite + TS. Talks only to the Node API; Supabase is used for sign-in only. Hash router (`#/`, `#/source/:id`, `#/settings`).
- `services/api` — Node 22 + Express 5 + TS via `tsx` (no build step). Kysely/`pg` direct to Postgres. Queue consumers run in the same process (`server.ts`).
- `services/ai-service` — Python 3.12 worker (uv). Consumes `process_source`, writes `extraction_runs`, replies on `extraction_results`.
- `packages/schemas` — JSON Schema = canonical Node/Python contract; `pnpm gen` regenerates TS + Pydantic (commit the output).
- `supabase/migrations` — schema, RLS, `ai_worker` role, PGMQ queues (`ingest`, `process_source`, `extraction_results`, `calendar_actions`, plus `*_test` copies used only by tests).

## Commands (repo root)
- `pnpm install` · `uv sync --directory services/ai-service`
- `pnpm dev:api` · `pnpm dev:worker` · `pnpm dev:web` · `pnpm db:start` (local Docker Supabase)
- `pnpm typecheck` · `pnpm test` (web + API vitest + pytest) · `pnpm gen`
- Eval harness (spends Cloudflare Neurons): `uv run --directory services/ai-service python -m app.evaluation.run --only "a,b" --repeat 2 --max-neurons 900`. Fixtures: `uv run --directory services/ai-service python ../../tests/evaluation/make_fixtures.py`.

## Hard invariants (do not break)
1. Nothing external (Calendar, messaging) happens without explicit approval. Extraction only creates `draft` records.
2. Record approval and Calendar approval are separate steps; neither path calls the other.
3. Source insert + job enqueue in **one transaction**. Webhooks never download media or call AI.
4. The worker uses the restricted `ai_worker` role, never the service-role key; it cannot touch records/approvals/calendar/token tables.
5. Every Node query is scoped by `user_id` (Node bypasses RLS). RLS stays on as defence in depth.
6. Date-only values stay dates (`*_date`); final dates are resolved deterministically in Python, not by the LLM.
7. Documents are untrusted (prompt injection). No automatic fallback of private content to another AI provider.
8. Never commit secrets; never log tokens or message bodies.
9. **Integration tests only touch the LOCAL database** (`src/test/testDb.ts`: `TEST_DATABASE_URL`, local hosts enforced). `DATABASE_URL` in `.env` is the real hosted DB.

## Environment (as of 2026-11-14)
- `.env` points the API and worker at the **hosted** Supabase project (session pooler; the worker connects as `ai_worker.<project-ref>`). The local Docker stack is used for tests only.
- Apply new migrations to the hosted DB with psql against `DATABASE_URL` (see `docs/deploy-vercel.md`), and to local with `pnpm db:reset`.
- `WEB_ORIGIN` is a comma-separated list (Vercel site + `http://localhost:5173`); the first entry is the Google OAuth return target.
- `VITE_SUPABASE_ANON_KEY` in `.env` is empty until the user pastes the hosted anon key; Vercel has its own copy of the `VITE_*` values.
- `.env` changes need an API/worker restart. The frontend is deployed on Vercel from `main` (root dir `apps/web`); `check-legal.mjs` fails the build if policy placeholders return.

## Status
- **M1–M4 done.** Upload → extraction → review → Google Calendar works; Calendar verified against real Google by the user. Hosted Supabase verified end to end (sign-in → upload → worker → drafts).
- **M5 WhatsApp: built, tested against a fake Meta, switched off.** Meta disabled the app and WhatsApp Business account (2026-11-14, "Terms of Acceptable Use"). Do not create replacement Meta accounts. Unofficial libraries (Baileys, whatsapp-web.js) evaluated and **not adopted** (ToS violation, full-account access, supply-chain incident); details and the only acceptable design if the user insists are in `docs/whatsapp.md`. Full Meta setup is kept in the guide for the case Meta approves the use.
- **M6 Telegram intake: built and tested against a FAKE Telegram; not yet run against the real bot** (needs the user's BotFather token in `.env`: `TELEGRAM_BOT_ENABLED=true`, `TELEGRAM_BOT_TOKEN`). Long polling (no public URL), pairing by one-time hashed code in `integrations.config`, text/forwarded/photo/document/voice intake through the WhatsApp ingest code (parameterised by channel), voice transcribed by Cloudflare Whisper in the worker, reply cards with Approve/Reject then a separate Add-to-Calendar button, Settings → Telegram panel, privacy policy updated. Migration `20261115000000_telegram.sql` applied to local and hosted DBs; hosted bucket allows `audio/ogg`. Guide: `docs/telegram.md`. Captions on photos/documents go to extraction as a first-page note (untrusted, 1000 chars, live-checked). Not yet: assistant/to-do list (M7), "I heard" voice echo, Whisper Neurons are not counted by the budget guard.
- **Next (plan v1.2 numbering):** run M6 live, then M7 Telegram assistant + living to-do list (templated answers, task state, reminders, digest), M8 email forwarding, M9 product intelligence / change detection, M10 reliability. Design: plan §8A (long polling as built; simpler state than first drafted).
- **Telegram design rules (plan §8A, enforced by `telegram.integration.test.ts`, mutation-checked):** the model only *interprets* owner messages into a validated intent; Node executes and templates write every answer (no model-written facts). Forwarded content is always a notice, never an instruction. Approvals (record and Calendar, still separate) only via button presses mapped to single-use server-side `chat_actions`. The bot messages only the paired chat; outbound sends are at-most-once. Voice → Cloudflare Whisper in the worker; `ai_worker` still cannot read records.
- **User-side to-dos:** turn off "Allow new users to sign up" on the hosted project; paste the hosted anon key into `.env`; a stable API host (the quick tunnel's URL changes on restart); Google redirect URI for the deployed site.

## Known gaps
- Not built: self-service data deletion (deletion is by request), request-clarification, duplicate-candidate display, audit-log page, undo approval, Calendar event deletion, recreating an event deleted in Google.
- Opportunity "apply by" dates sync as an all-day event, not a deadline. A caption is passed to extraction only as a note on the file's FIRST page (a separate follow-up message is not linked to an earlier photo).
- Spend is tracked per job on the provider (`provider.usage`, reset by `begin_job()`), so FAILED attempts are written to `model_usage` with an `error_type` (a timed-out call is counted as a flat `TIMEOUT_NEURONS` estimate, since Cloudflare usually finishes it; Whisper Neurons are counted only if Cloudflare reports them). Runs store the real `PROMPT_VERSION` (bump it in `extraction/prompt.py` when the prompt changes) and the models actually used.
- Extraction quality: reliable on the 12-input synthetic golden set with OCR (2 repeats), but n is small and output is non-deterministic even at temperature 0, so human review is mandatory.
- Typed Kysely schema (kysely-codegen) not generated; `Kysely<any>`. There is no manual 'retry this notice' yet (a stuck source has to be re-queued by SQL).
- Provider errors (timeouts) back off 5-10 minutes (`retry_delay`), not seconds. The worker has no HTTP server (the unused FastAPI app was removed 2026-11-15).

## Decisions / deviations from the plan
- pnpm scripts instead of a justfile; API runs via `tsx`; generated TS types imported with `import type` only.
- Python pinned to 3.12 (psycopg/pydantic wheels). Worker messages dumped with `exclude_none=True` (schema forbids null optionals).
- Telegram state (pairing, offset, later preferences) lives in `integrations.config` jsonb, written only by atomic `||`/`-` merges; callback data is `<verb>:<source id>`; approvals from the bot record `note='telegram'`. API tests for different channels must use different `*_test` queue names (files run in parallel).
- `ai_worker` cannot read `profiles`, so `preselected` is computed in Node at read time from the current profile.
- Extraction defaults: **Mistral Small 3.1 24B vision** (`@cf/mistralai/mistral-small-3.1-24b-instruct`, chat `messages` with the image as a data URL, `max_tokens` 12000) with the page image on every page (`PDF_VISION=always`); it replaced the Llama 3.2 11B on 2026-11-15 after the 11B gave up on a real dense timetable (dates as columns, 6 branches x 7 dates: answered with an "example" and `...`, which the text-only repair turned into `[]` = "nothing found"). Mistral read all 38 cells (~480 Neurons, ~2.5 min for that page; Llama 4 Scout got 28/38). The 11B still works via `CLOUDFLARE_VISION_MODEL` (legacy prompt+image format). Incomplete answers now fail visibly (`PermanentFailure` with a readable reason): output at the token limit, elided lists (`...`, "just an example"), or an empty repair of an answer that had records. 70B text model (8000 max tokens) for text-only pages and the single repair retry, local RapidOCR on image pages. OCR text drives grounding (strict for native PDF text, lenient for OCR), evidence verification and single-date backfill. Daily Neuron budget guard 8000.
- Date parsing is regex-based on the model's short `raw_date_text`, not whole documents.
- Provider data policy: only Cloudflare receives document content; no automatic fallback.
- Web styling: plain CSS design tokens with light/dark (`styles.css`), no Tailwind.

## Gotchas
- Stopping a background shell task does NOT kill its child node/python processes. Kill by command line (`Get-CimInstance Win32_Process` matching `src/server.ts` / `app.workers.consumer`) before restarting, or you run stale code. `tsx start` does not hot-reload.
- `uv run --directory` (not `--project`) so `app` is importable.
- Shared helpers: `queue/retry.ts#sleep` (abortable wait), `files/download.ts` (`readCapped` + `PermanentMediaError`/`TransientMediaError`) are used by every queue consumer and downloader; do not re-copy them.
- The local Docker DB clock drifts ~3.5% fast and snaps back ~0.8 s every ~18 s: PGMQ messages can be briefly invisible and `now()` ordering can invert. Tests use `readVisible` and explicit timestamps; suspect the clock first for new timing flakes.
- `pg` returns `date` columns as plain strings (type parser 1082), otherwise date-only values shift a day.
- PGMQ `send`/`archive` use `RETURNING`, so roles need SELECT on the queue/archive tables.
- Supabase's connection-string template wraps the password in `[ ]`; the brackets must be removed.
- Inspect the local DB: `docker exec supabase_db_NoticeFlow psql -U postgres`.
