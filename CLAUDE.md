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
- **Next (plan v1.2 numbering):** M6 Telegram intake (text/photo/document/voice, reply cards with buttons), M7 Telegram assistant + living to-do list (templated answers, task state, reminders, digest), M8 email forwarding, M9 product intelligence / change detection, M10 reliability. Design: plan §8A.
- **Telegram design rules (plan §8A):** the model only *interprets* owner messages into a validated intent; Node executes and templates write every answer (no model-written facts). Forwarded content is always a notice, never an instruction. Approvals (record and Calendar, still separate) only via button presses mapped to single-use server-side `chat_actions`. The bot messages only the paired chat; outbound sends are at-most-once. Voice → Cloudflare Whisper in the worker; `ai_worker` still cannot read records.
- **User-side to-dos:** turn off "Allow new users to sign up" on the hosted project; paste the hosted anon key into `.env`; a stable API host (the quick tunnel's URL changes on restart); Google redirect URI for the deployed site.

## Known gaps
- Not built: self-service data deletion (deletion is by request), request-clarification, duplicate-candidate display, audit-log page, undo approval, Calendar event deletion, recreating an event deleted in Google.
- Opportunity "apply by" dates sync as an all-day event, not a deadline. WhatsApp captions are stored but not extracted.
- Neurons spent on failed model attempts are not recorded in `model_usage` (budget guard undercounts; Cloudflare's 4006 limit is the backstop).
- Extraction quality: reliable on the 12-input synthetic golden set with OCR (2 repeats), but n is small and output is non-deterministic even at temperature 0, so human review is mandatory.
- Typed Kysely schema (kysely-codegen) not generated; `Kysely<any>`.

## Decisions / deviations from the plan
- pnpm scripts instead of a justfile; API runs via `tsx`; generated TS types imported with `import type` only.
- Python pinned to 3.12 (psycopg/pydantic wheels). Worker messages dumped with `exclude_none=True` (schema forbids null optionals).
- `ai_worker` cannot read `profiles`, so `preselected` is computed in Node at read time from the current profile.
- Extraction defaults: Cloudflare 11B vision model with the page image on every page (`PDF_VISION=always`), 70B text model for text-only pages and the single repair retry, local RapidOCR on image pages. OCR text drives grounding (strict for native PDF text, lenient for OCR), evidence verification and single-date backfill. Daily Neuron budget guard 8000.
- Date parsing is regex-based on the model's short `raw_date_text`, not whole documents.
- Provider data policy: only Cloudflare receives document content; no automatic fallback.
- Web styling: plain CSS design tokens with light/dark (`styles.css`), no Tailwind.

## Gotchas
- Stopping a background shell task does NOT kill its child node/python processes. Kill by command line (`Get-CimInstance Win32_Process` matching `src/server.ts` / `app.workers.consumer`) before restarting, or you run stale code. `tsx start` does not hot-reload.
- `uv run --directory` (not `--project`) so `app` is importable.
- The local Docker DB clock drifts ~3.5% fast and snaps back ~0.8 s every ~18 s: PGMQ messages can be briefly invisible and `now()` ordering can invert. Tests use `readVisible` and explicit timestamps; suspect the clock first for new timing flakes.
- `pg` returns `date` columns as plain strings (type parser 1082), otherwise date-only values shift a day.
- PGMQ `send`/`archive` use `RETURNING`, so roles need SELECT on the queue/archive tables.
- Supabase's connection-string template wraps the password in `[ ]`; the brackets must be removed.
- Inspect the local DB: `docker exec supabase_db_NoticeFlow psql -U postgres`.
