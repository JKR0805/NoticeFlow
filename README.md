# NoticeFlow

[![CI](https://github.com/JKR0805/NoticeFlow/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/JKR0805/NoticeFlow/actions/workflows/ci.yml)
[![Uptime](https://github.com/JKR0805/NoticeFlow/actions/workflows/uptime.yml/badge.svg)](https://github.com/JKR0805/NoticeFlow/actions/workflows/uptime.yml)

A private, single-user app that turns academic notices (exam timetables, assignment sheets, course emails,
internship posters) into records you review, and then, only with your approval, into Google Calendar events.

```
upload ─► extraction (local OCR + Cloudflare Workers AI) ─► draft records ─► you review / edit / approve
                                                                           └─► you approve again ─► Google Calendar
```

Nothing reaches your calendar automatically: extraction only creates drafts, and approving a record and adding
it to the calendar are separate decisions.

## How it fits together

```mermaid
flowchart LR
  web["Web app<br/>React"] -->|HTTPS| api["API and queue consumers<br/>Node, Express"]
  tg["Telegram bot"] <-->|long polling| api
  api -->|"rows and jobs in one transaction"| db[("Postgres + PGMQ<br/>Supabase")]
  db -->|process_source| worker["AI worker<br/>Python, OCR, date rules"]
  worker -->|extraction_results| db
  worker -->|"page image or text"| cf["Cloudflare Workers AI"]
  api -->|"only after the second approval"| cal["Google Calendar"]
```

The worker connects with a restricted database role: it can read jobs and write extraction results, but it cannot read or
change records, approvals or calendar tokens.

```mermaid
flowchart LR
  pr["Pull request or main"] --> checks["Schema drift<br/>lint, types, unit tests, builds"]
  pr --> integ["All migrations on an empty database<br/>API and worker integration tests"]
  pr --> demo["Demo image<br/>Playwright"]
  pr --> img["API, worker and web images"]
  checks & integ & demo & img --> ok{"CI passed"}
  ok -->|"main only"| deploy["Migrate and deploy the demo"] --> smoke["Wait for this commit<br/>on /health and /ready"]
```

## Status

| Area | State |
|---|---|
| Upload, extraction, review, Google Calendar | Working; checked by hand against real Google in November 2026 |
| Job tracking, dead-letter list, manual retry | Working; tested against real Postgres and PGMQ with fake providers |
| Health, readiness, structured logs, status strip | Working |
| Telegram intake | Built and tested against a fake Telegram; [live run still to do](docs/verification.md) |
| Public demo | Built and tested in Docker; [not deployed yet](docs/demo.md) |
| WhatsApp | **Switched off**: Meta disabled the account. The adapter is kept for reference |
| Assistant, to-do list, reminders, e-mail forwarding | Planned, not built |

## What works

- **Upload** PDFs and images (PNG/JPEG/WEBP). Files are identified by content, deduplicated and stored privately.
- **Extraction:** page rendering, deskew, local OCR (RapidOCR), a vision model on Cloudflare Workers AI, then
  deterministic post-processing. Dates are resolved by code, not the model (DD/MM by default, with warnings for
  ambiguous, relative or missing dates). Every record must be grounded in the source text, and its evidence quotes
  are shown next to the original.
- **Review:** side-by-side original and editable records, bulk approve/reject, pre-selection of the rows that
  match your branch/section/semester, full edit history.
- **Google Calendar:** a dedicated "NoticeFlow" calendar (`calendar.app.created` scope, so it cannot see your
  other calendars), idempotent event creation, conflict detection when an event was edited in Google.
- **Failures you can see and fix:** each notice shows whether it is queued, retrying (for example 2/3) or failed and why. A
  *Failed / Needs Retry* list has a Retry button that cannot run a job twice or create a second calendar event.
- **Operations:** `/health`, `/ready`, a status strip with queue depths, worker heartbeat and AI spend, JSON logs that share
  one request id across both services, and clean shutdown. See [docs/monitoring.md](docs/monitoring.md).
- **WhatsApp:** a receive-only Cloud API adapter exists but is **switched off**; Meta disabled the business
  account. See [docs/whatsapp.md](docs/whatsapp.md).

## Telegram

A private Telegram bot ([docs/telegram.md](docs/telegram.md), plan §8A) takes text, photos, PDFs and voice notes, replies
with what it found, and offers Approve / Reject buttons, then a separate "Add to Google Calendar" button. Nothing is
approved or added until you press a button. It uses long polling, so it needs no public URL. It is built and tested against
a fake Telegram; pair it with your own bot token to use it.

Planned, not built: an assistant that answers questions about your own records and keeps a to-do list with reminders and a daily digest,
then email forwarding and change detection for revised timetables.

## Layout

| Path | What |
|---|---|
| `apps/web` | React + Vite dashboard (deployable to Vercel) |
| `services/api` | Node + Express API: auth, uploads, review, Calendar, webhooks, queue consumers |
| `services/ai-service` | Python worker: document processing and extraction |
| `packages/schemas` | JSON Schemas shared by Node and Python (TS and Pydantic are generated) |
| `supabase/migrations` | Postgres schema, row-level security, least-privilege worker role, PGMQ queues |
| `tests/evaluation` | Synthetic golden set and fixture generator for the extraction harness |
| `deploy/`, `render.yaml` | The public demo's image and hosting description |
| `.github/workflows` | CI, gated demo deployment, uptime check |
| `docs/` | Setup and operations guides |

## Running it locally

Requirements: Node 22+, pnpm 10, [uv](https://docs.astral.sh/uv/), Docker (for the local database and tests).

```sh
pnpm install
uv sync --directory services/ai-service
cp .env.example .env        # then fill it in (see the comments in the file)
pnpm db:start               # local Supabase: Postgres, Auth, Storage, applies the migrations
pnpm dev:api                # http://localhost:4000
pnpm dev:worker
pnpm dev:web                # http://localhost:5173
```

The app is single-user: create your user in Supabase (Authentication → Users), put its UUID in
`ALLOWED_USER_ID`, and keep public sign-ups disabled.

## Tests

```sh
pnpm lint && pnpm lint:py      # ESLint; Ruff and mypy
pnpm typecheck
pnpm test                      # web + API (vitest) and worker (pytest)
pnpm --filter @noticeflow/web test:e2e   # Playwright against a running demo (docs/demo.md)
```

API integration tests run against the **local** Docker database only (`TEST_DATABASE_URL`, local hosts
enforced) and skip themselves when it is not running; CI sets `REQUIRE_TEST_DB=1`, which turns a skip into a failure. External services (Google, Meta) are replaced by fakes.

The extraction harness calls the real model and spends Cloudflare Neurons:
`uv run --directory services/ai-service python -m app.evaluation.run --max-neurons 900`.

## Guides

- [The public demo](docs/demo.md), [monitoring and recovery](docs/monitoring.md), [live verification log](docs/verification.md)
- [Google Calendar setup](docs/google-setup.md) and [publishing the OAuth app](docs/google-publish.md)
- [Deploying the site to Vercel and setting up hosted Supabase](docs/deploy-vercel.md)
- [WhatsApp: status, full Cloud API setup, and why unofficial libraries were not adopted](docs/whatsapp.md)
- Design: [docs/NoticeFlow_Implementation_Plan.md](docs/NoticeFlow_Implementation_Plan.md)

## Data handling

Only the documents you upload are processed. Cloudflare Workers AI receives page images/text for extraction
(no automatic fallback to any other AI provider); OCR runs locally. Google receives only the events you approve.
Secrets live in `.env`, which is git-ignored. See [the privacy policy](apps/web/public/privacy.html).
