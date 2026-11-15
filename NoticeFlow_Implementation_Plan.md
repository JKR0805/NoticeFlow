# NoticeFlow --- Complete Implementation Plan

**Version:** 1.2 (revised from 1.1)\
**Prepared:** 14 November 2026 · **Revised:** 14 November 2026 (v1.2)\
**Project:** Private, single-user personal/portfolio project\
**Core workflow:** Receive a notice → understand it → create structured
records → review/edit → approve → synchronise to Google Calendar.

------------------------------------------------------------------------

## 0. Changes

### v1.2 --- Telegram assistant; WhatsApp disabled

-   **WhatsApp outcome:** the receive-only Cloud API adapter was built (M5) and tested against a fake Meta.
    During the first live test Meta disabled the app and its WhatsApp Business account for "breach of Terms of
    Acceptable Use" (14 November 2026), which is the policy gate this plan warned about (§1, §8.3, §8.4). The
    code stays in the repository, switched off. Unofficial WhatsApp libraries were evaluated and rejected (§8.1).
-   **New chat channel, Telegram (§8A):** a private bot that accepts text, photos, documents and voice notes,
    replies, and acts as a living to-do list (answers, reminders, daily digest, done/snooze/undo). The model
    only interprets messages; code executes and templates write the answers. Approvals still need an explicit
    button press, and record approval and Calendar approval stay separate.
-   **Scope (§2):** voice transcription (Telegram voice notes, via Cloudflare Whisper) and bot replies to the
    owner move into scope.
-   **Data model (§7, §8A.9):** task state on records, reminders, chat turns, outbound messages, preferences.
-   **Milestones (§18):** new M6 (Telegram intake) and M7 (Telegram assistant and to-do list); email becomes
    M8, product intelligence M9, reliability M10.

### v1.1 --- fixes to v1.0

This revision fixes architectural gaps, security holes and data-model
defects found while reviewing v1.0.

  -----------------------------------------------------------------------
  Area                    Problem in v1.0             Fix in v1.1
  ----------------------- --------------------------- -------------------
  Data flow               No return path from Python  Two PGMQ queues:
                          to Node; `AI_SERVICE_URL`   `process_source`
                          implied synchronous HTTP    (Node→Python) and
                                                      `extraction_results`
                                                      (Python→Node) (§4)

  Webhook                 Media downloaded before     Webhook only
                          returning 200               persists + enqueues
                                                      in one transaction;
                                                      a Node worker
                                                      fetches media (§8)

  Python permissions      Python held the Supabase    Dedicated
                          service-role key (bypasses  `ai_worker` Postgres
                          RLS)                        role; files via
                                                      Node-issued signed
                                                      URLs (§4, §16)

  Transactions            supabase-js cannot run      Node uses direct
                          multi-statement             Postgres (`pg` +
                          transactions                Kysely) for domain
                                                      writes (§4, §5)

  Retries                 PGMQ has no native          `read_ct` limit →
                          dead-letter queue           `pgmq.archive` +
                                                      job `failed` (§4)

  Inbound auth            Anyone could message the    Sender allowlist;
                          number / email address      unknown senders
                                                      quarantined (§8, §9)

  Auth                    Public sign-up open by      Sign-ups disabled;
                          default; RLS role unclear   Node checks allowed
                                                      user ID (§16)

  Dates                   `deadline` was a            Separate `*_at`
                          timestamp despite           (timestamptz) and
                          date-only rule; no          `*_date` (date)
                          DD/MM, year or relative-    fields; deterministic
                          date rules                  date resolution
                                                      (§7, §10, §12)

  Data model              No field-level evidence,    `notice_evidence.field_name`,
                          no revisions table, no      `record_revisions`,
                          state machine, undefined    status enums,
                          `last_synced_version`       `calendar_links`
                                                      columns (§7)

  Branches                Multi-branch tables noted   Moved to §3.2;
                          in the wrong section;       profile gains
                          profile had no branch       branch/section;
                                                      deterministic row
                                                      filter

  Google                  Testing-mode refresh        Production-mode
                          tokens expire after 7       consent screen;
                          days; scope undecided;      dedicated calendar;
                          idempotency vague           deterministic event
                                                      IDs + etag patches
                                                      (§15)

  Email                   No inbound mechanism named  Cloudflare Email
                                                      Routing → Email
                                                      Worker → Node (§9)

  WhatsApp                24-hour temporary token;    System User token;
                          first demo depended on      milestones reordered
                          the policy-gated channel    so upload →
                                                      Calendar works first;
                                                      fallback channel
                                                      (§8, §18)

  AI                      Provider received whole     Page-based provider
                          file bytes; one model       interface; benchmark
                          chosen before evaluation;   harness before model
                          evaluation started at M7    choice; golden set
                                                      in M2 (§11, §17)

  Contracts               No single source of truth   JSON Schema canonical;
                          for schemas                 generated TS +
                                                      Pydantic; CI drift
                                                      check (§4, §6)

  Operations              Supabase Free pauses idle   Keep-alive / upgrade
                          projects; monorepo tooling  note; pnpm + uv
                          unspecified                 (§5, §20)
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 1. Executive summary

NoticeFlow is a student-focused academic and opportunity organiser. It
collects examination schedules, assignments, class timetable changes,
online-course notices, internships, scholarships and other opportunities
from manual uploads, a private Telegram bot and email (WhatsApp was
built but is disabled; §8). It converts unstructured
content into structured, traceable records. The user reviews and
approves records before any external action.

### Confirmed decisions

  Area                    Decision
  ----------------------- --------------------------------------------------------------
  Usage                   Private, single-user project; not initially a public service
  Frontend                React + Vite + TypeScript
  Main backend            Node.js + Express + TypeScript
  AI service              Python worker (FastAPI only for health/admin endpoints)
  Database/Auth/Storage   Supabase
  Queue                   Supabase Queues / PGMQ (two queues, both directions)
  First ingestion         Manual upload (core loop is proven before external channels)
  WhatsApp                Cloud API adapter built; disabled after Meta suspended the account (§8)
  Chat channel            Private Telegram bot: intake + conversational to-do assistant (§8A)
  Email                   Forwarding via Cloudflare Email Routing first; Gmail API later
  Calendar                Google Calendar API, dedicated NoticeFlow calendar
  AI                      Provider-independent adapters; benchmark before choosing
  External actions        Explicit user approval required
  Timezone                `Asia/Kolkata`, configurable; DD/MM date default

### Product statement

> NoticeFlow collects information from uploaded documents, a private
> Telegram bot and email, understands academic and opportunity-related
> notices, organises them into structured records and a living to-do
> list, and lets the student review and approve calendar actions.

### Important platform caveats

A private project is not automatically exempt from third-party terms.

1.  Meta's current WhatsApp Business Platform Terms state that Platform
    Services are for business, commercial and authorised purposes, not
    personal use. A private personal organiser may not fit this
    permitted-use description. Use Meta's test assets during development
    and obtain clarification before connecting a real business number
    for a purely personal workflow.
2.  Meta's terms also restrict AI Providers from using the WhatsApp
    Business Solution directly or indirectly to make AI technology
    available when AI is the primary rather than incidental/ancillary
    functionality, as determined by Meta.
3.  A receive-only dropbox, no AI replies, separate backend processing
    and private dashboard make NoticeFlow distinguishable from a
    WhatsApp chatbot, but do not establish an exemption.
4.  Meta permits retaining an AI Provider as a third-party service
    provider subject to conditions, including restrictions on using
    Business Solution Data to create, develop, train or improve AI
    models. This does not itself resolve the separate AI Provider
    restriction.

Therefore WhatsApp is built as an **ingestion adapter**, not as the
product's foundation. The core loop (upload → extract → review →
Calendar) is delivered first and does not depend on Meta. Real-number
eligibility and the AI policy interpretation remain explicit gates.

**Fallback if the Meta gate fails:** keep email forwarding as the
primary push channel and optionally add a Telegram bot adapter (Telegram
bots are permitted for personal use). Both feed the same `source_items`
pipeline. See [Section 22](#22-official-documentation-and-references).

**Outcome (14 November 2026):** the gate failed. Meta disabled the app and
WhatsApp Business account during the first live test. Telegram (§8A)
is now the chat channel and email forwarding (§9) the second push
channel. No replacement Meta accounts are to be created.

------------------------------------------------------------------------

## 2. Scope

### In scope

-   Manual image/PDF upload (first ingestion channel).
-   Private Telegram bot: text, photo, document and voice-note intake;
    replies, questions about the user's own records, a to-do list with
    reminders and a daily digest (§8A).
-   Voice-note transcription for the Telegram channel.
-   WhatsApp Business Cloud API inbound adapter (built; disabled, §8).
-   Email forwarding into NoticeFlow.
-   Later Gmail OAuth integration with narrow access.
-   Native PDF/email text extraction.
-   OCR and visual understanding for scanned PDFs and images.
-   Table-aware timetable extraction, including multi-branch tables.
-   Classification and structured extraction with field-level evidence.
-   Deterministic date/time resolution.
-   Duplicate and change detection.
-   Student-specific academic and opportunity records.
-   Editable review screen.
-   Approval workflow and audit trail.
-   Google Calendar creation/update after approval.
-   Model evaluation and usage tracking.

### Explicitly out of scope initially

-   Public multi-user SaaS deployment.
-   General-purpose chatbot. The Telegram assistant answers only from
    NoticeFlow's own records and never generates facts.
-   Sending messages to anyone other than the paired owner.
-   Treating forwarded content as instructions.
-   AI-generated WhatsApp replies or automated WhatsApp reminders.
-   Automatic email replies.
-   Automatic internship/course registration.
-   Unrestricted autonomous agents.
-   Reading arbitrary personal WhatsApp chats or groups.
-   Unofficial WhatsApp Web automation, scraping or reverse-engineered
    clients.
-   Audio transcription outside Telegram voice notes (WhatsApp/email
    audio is stored as `unsupported`).
-   Native mobile app.
-   Vector database without a demonstrated need.
-   Microservices beyond the Node application and Python AI-processing
    boundary.
-   Calendar deletion without explicit approval.

------------------------------------------------------------------------

## 3. Main user journeys

### 3.1 Upload or forward a notice → dashboard → Calendar

1.  User uploads a file in the dashboard, or sends/forwards a message,
    image, PDF or voice note to the Telegram bot (§8A), or forwards an
    email.
2.  For WhatsApp/email, the inbound request is authenticated (signature
    / HMAC) and the sender is checked against the allowlist. Unknown
    senders are quarantined.
3.  In **one database transaction**, Node records the source and
    enqueues the next job. The webhook returns HTTP 200 immediately.
4.  If media exists, a Node queue worker retrieves it via the Graph API
    media ID (WhatsApp) or from the parsed MIME (email).
5.  Original content and attachments are stored in private Supabase
    Storage.
6.  A `PROCESS_SOURCE` job is added to the `process_source` queue.
7.  The Python worker processes the source: file identification, PDF
    parsing/image preprocessing, OCR/vision, classification,
    extraction, deterministic date resolution and duplicate/change
    candidate detection. It writes an `extraction_runs` row and sends a
    message to the `extraction_results` queue.
8.  A Node consumer validates the result against the shared schema and
    persists draft records.
9.  Dashboard shows the original source beside extracted fields.
10. User edits, approves or rejects records.
11. Only approved records become internal NoticeFlow records.
12. Calendar events are created only after a separate explicit Calendar
    approval.
13. Google event IDs are mapped to internal records.

**A received WhatsApp message or email must never directly create a
Calendar event.**

### 3.2 Examination timetable

-   Preserve the original file.
-   Detect table structure.
-   Extract one candidate record per exam row.
-   Preserve subject/date/start/end-time relationships.
-   **Handle tables that list multiple branches/sections in one table:**
    extract every row together with its `applies_to` (branch, section,
    semester) value; a deterministic filter pre-selects rows matching
    the student profile. Non-matching rows stay visible but unselected.
-   Show all rows in an editable table.
-   Flag missing or ambiguous values.
-   Allow approval of selected rows or the entire timetable.
-   Create Calendar events only for approved rows.

### 3.3 Assignment notice

Extract subject, assignment title, description/questions, deadline,
submission method, format, marks and instructions when present. An
assignment is a task with a deadline, not automatically a Calendar
event. On approval the user may optionally add a deadline marker to the
NoticeFlow calendar (all-day if the deadline has no time). Google Tasks
is a later option.

### 3.4 Course examination email

Extract provider/course, exam date/time, registration deadline,
duration, eligibility, instructions, course URL and required documents.
Create a course record and relevant event/deadline records.

### 3.5 Changed timetable

Identify a likely existing record, compare old and new values, store a
proposed change in `record_revisions`, show a field-level diff, retain
both source documents and ask for approval. Patch the existing Google
event after approval rather than creating a duplicate.

### 3.6 Telegram: forward, ask, act

1.  The student forwards a timetable photo to the bot. The bot replies
    "Got it, reading your timetable..." and, when extraction finishes,
    sends a card with the extracted rows for their branch and buttons:
    Approve / Reject / Open in dashboard.
2.  They press Approve. The card updates and offers a separate
    "Add to Google Calendar" button.
3.  Later they send a voice note: "what's due this week?". The bot
    replies "I heard: what's due this week?" and a list built from their
    approved, open records.
4.  "Done with the DBMS assignment" → the bot marks it done (with Undo).
5.  The evening before the exam the bot sends a reminder; each morning a
    digest of today's items and anything waiting for review.

------------------------------------------------------------------------

## 4. Architecture

Use a **modular Node application plus a separate Python AI worker**. Do
not create many microservices.

``` text
INPUTS
  Manual upload (dashboard)
  Telegram bot  (long polling + paired owner; replies via the telegram_out queue, §8A)
  WhatsApp Business Cloud API  (signature + sender allowlist; DISABLED, §8)
  Email forwarding via Cloudflare Email Worker (HMAC + sender allowlist)
  Gmail later
          |
          v
NODE.JS APPLICATION API  ------------------------------+
  Webhooks, auth, source records, integrations,        |
  storage orchestration, approvals, Calendar actions   |
  Node queue worker: media fetch, result persistence   |
          |                                            |
          | (same transaction: source row + enqueue)   |
          v                                            |
SUPABASE POSTGRES / PGMQ                               |
  queue: process_source      ----> PYTHON AI WORKER    |
                                   (ai_worker DB role) |
                                   - signed URL from --+  (internal endpoint)
                                     Node for files
                                   - PDF parsing
                                   - preprocessing
                                   - OCR / vision
                                   - classification
                                   - structured extraction
                                   - date resolution
                                   - writes extraction_runs
  queue: extraction_results  <---- sends result message
          |
          v
NODE CONSUMER: validate (Ajv) → persist DRAFT records + evidence
          |
          v
REACT DASHBOARD → USER APPROVAL → NODE → GOOGLE CALENDAR
```

### Component responsibilities

  -----------------------------------------------------------------------
  Component                           Owns
  ----------------------------------- -----------------------------------
  React                               Dashboard, review, editing and
                                      approval UI. Uses Supabase only
                                      for sign-in; all data via Node.

  Node.js API                         Auth verification, ingestion,
                                      integrations, application records,
                                      approvals and Calendar actions

  Node queue worker                   Media download, result validation
                                      and draft persistence, Calendar
                                      retries

  Python worker                       PDF/image processing, OCR/vision,
                                      classification, extraction, date
                                      resolution, evaluation

  Supabase DB                         Application source of truth

  Supabase Storage                    Private originals and derived
                                      previews

  Supabase Queues (PGMQ)              Durable background work in both
                                      directions

  Meta                                WhatsApp message delivery/webhooks

  Cloudflare Email Routing            Inbound email delivery

  Google                              Approved Calendar events
  -----------------------------------------------------------------------

### Database ownership and permissions

Node owns product state and external actions. Python is a processing
service with least-privilege access.

-   Node creates source records and jobs.
-   Python connects with a dedicated **`ai_worker` Postgres role**
    (`WORKER_DATABASE_URL`), not the Supabase service-role key. Grants:
    -   read/delete/archive on `process_source`, send on
        `extraction_results`;
    -   `SELECT` on `source_items` and `attachments`;
    -   `INSERT` on `extraction_runs` and `model_usage`, and `UPDATE` of
        status columns on `processing_jobs`;
    -   no access to `notice_records`, `approvals`, `calendar_links`,
        `integrations` or tokens.
-   Python obtains file bytes through a short-lived signed URL from
    `POST /internal/attachments/:id/signed-url` on Node, authenticated
    with `AI_SERVICE_AUTH_TOKEN`. That endpoint is not exposed publicly.
-   Node validates the extraction output and persists draft records.
-   Node handles approvals and Calendar synchronisation.

### Data access in Node

`supabase-js` cannot run multi-statement transactions. Node therefore
uses:

-   a direct Postgres connection (`pg` + Kysely) for all domain writes,
    PGMQ `send`/`read`/`archive` calls and transactions (for example
    "insert source + enqueue" and "approve record + create action");
-   `supabase-js` (or the JWKS) only for Auth JWT verification and
    Storage operations.

### Service communication

Use PGMQ queues for asynchronous processing. Do not make an upload or
webhook request wait for media download or the model pipeline. Queue
messages contain IDs and minimal metadata, not file bytes.

``` json
{
  "job_id": "uuid",
  "source_id": "uuid",
  "user_id": "uuid",
  "job_type": "PROCESS_SOURCE",
  "schema_version": "1.1"
}
```

  Queue                  Producer   Consumer   Job types
  ---------------------- ---------- ---------- -------------------------------------------
  `ingest`               Node       Node       `FETCH_WHATSAPP_MEDIA`, `PARSE_EMAIL`
  `process_source`       Node       Python     `PROCESS_SOURCE`
  `extraction_results`   Python     Node       `EXTRACTION_COMPLETE`, `EXTRACTION_FAILED`
  `calendar_actions`     Node       Node       `CALENDAR_CREATE`, `CALENDAR_PATCH`

### Retry and failure semantics (PGMQ)

PGMQ has no built-in dead-letter queue, so the semantics are explicit:

-   Read with a visibility timeout longer than the maximum processing
    time for that job type. Long jobs extend it with `pgmq.set_vt`.
-   On success: `pgmq.delete` (or `archive` for audit).
-   On failure: leave the message; it becomes visible again after the
    timeout. Use exponential backoff with jitter via `set_vt`.
-   If `read_ct` exceeds the job's maximum attempts: `pgmq.archive` the
    message and set `processing_jobs.status = 'failed'` with the error.
-   The dashboard offers **manual retry**, which re-enqueues a new
    message for the same `processing_jobs` row.
-   Provider quota exhaustion marks the job `waiting_quota` and
    reschedules it; data is never dropped.

### Contracts

A versioned **JSON Schema in `packages/schemas` is the single source of
truth** for the Node/Python contract.

-   TypeScript types are generated with `json-schema-to-typescript`.
    Node also validates results at runtime with Ajv.
-   Pydantic models are generated with `datamodel-code-generator`.
    Python validates its own output before sending it.
-   A CI check regenerates both and fails if the committed files differ.

Do not rely on FastAPI `BackgroundTasks` as the durable queue.

------------------------------------------------------------------------

## 5. Technology stack

  -----------------------------------------------------------------------
  Layer                   Technology              Reason
  ----------------------- ----------------------- -----------------------
  Monorepo                pnpm workspaces (TS);   Simple, fast,
                          uv (Python); justfile   reproducible

  Frontend                React + Vite +          Dashboard
                          TypeScript

  UI                      Tailwind CSS +          Component system
                          shadcn/ui

  Data fetching           TanStack Query          Server state/caching

  Main API                Node.js + Express +     Integrations and
                          TypeScript              application logic

  DB access (Node)        `pg` + Kysely           Typed SQL and real
                                                  transactions

  Validation (Node)       Ajv + zod for request   Contract and input
                          bodies                  validation

  AI worker               Python process          Consumes durable jobs

  AI admin API            FastAPI                 Health and admin
                                                  re-run endpoints only

  Validation (Python)     Pydantic (generated)    Validate extraction
                                                  output

  Database                Supabase PostgreSQL     Relational source of
                                                  truth

  Auth                    Supabase Auth           Authentication
                          (sign-ups disabled)

  Storage                 Supabase Storage        Private files

  Queue                   Supabase Queues / PGMQ  Durable processing

  PDF                     PyMuPDF; pdfplumber     Native text/table
                          when useful             extraction

  Images                  Pillow; OpenCV if       Preprocessing
                          needed

  OCR                     PaddleOCR/Tesseract     Local OCR alternatives
                          benchmark

  Date resolution         `dateparser` + custom   Deterministic DD/MM,
                          rules                   year and relative-date
                                                  handling

  Vision                  Benchmarked adapters    Image understanding
                          (§11)

  Email parsing           `mailparser` (Node)     MIME headers, body and
                                                  attachments

  Inbound email           Cloudflare Email        Free inbound delivery
                          Routing + Email Worker

  Calendar                Google Calendar API     User-authorised sync

  WhatsApp                Meta Cloud API          Inbound channel

  Local infrastructure    Supabase CLI (local     Reproducible local
                          stack); Docker Compose  setup
                          optional

  Hosting                 Local first; Cloud      Keep deployment
                          Run/Vercel optional     optional
  -----------------------------------------------------------------------

Node is the main backend because ordinary application work is API,
webhook, authentication, database and integration orchestration. Python
is isolated to the document/AI pipeline because its PDF, OCR,
image-processing and evaluation ecosystem is convenient. Do not use
FastAPI merely to make an HTTP call to an LLM; Node can do that.

------------------------------------------------------------------------

## 6. Repository structure

``` text
noticeflow/
├── apps/
│   └── web/
│       └── src/
│           ├── components/
│           ├── features/
│           │   ├── inbox/
│           │   ├── academics/
│           │   ├── opportunities/
│           │   ├── courses/
│           │   ├── review/
│           │   ├── calendar/
│           │   └── integrations/
│           ├── hooks/
│           ├── services/
│           └── types/
├── services/
│   ├── api/
│   │   └── src/
│   │       ├── db/                 # Kysely client, generated DB types
│   │       ├── middleware/         # auth, raw-body, error handling
│   │       ├── modules/
│   │       │   ├── auth/
│   │       │   ├── users/
│   │       │   ├── sources/
│   │       │   ├── uploads/
│   │       │   ├── whatsapp/        (built; disabled)
│   │       │   ├── telegram/        (v1.2: polling, pairing, cards, outbound, assistant, reminders)
│   │       │   ├── email/
│   │       │   ├── files/
│   │       │   ├── jobs/
│   │       │   ├── records/
│   │       │   ├── revisions/
│   │       │   ├── approvals/
│   │       │   ├── calendar/
│   │       │   ├── internal/       # signed-URL endpoint for the worker
│   │       │   └── audit/
│   │       ├── queue/
│   │       │   ├── client.ts       # pgmq send/read/archive helpers
│   │       │   └── worker.ts       # ingest, extraction_results, calendar_actions
│   │       ├── crypto/             # AES-256-GCM token encryption
│   │       └── server.ts
│   ├── ai-service/
│   │   ├── app/
│   │   │   ├── api/                # FastAPI health/admin
│   │   │   ├── workers/            # process_source consumer
│   │   │   ├── document/
│   │   │   ├── pdf/
│   │   │   ├── image/
│   │   │   ├── ocr/
│   │   │   ├── vision/
│   │   │   ├── classification/
│   │   │   ├── extraction/
│   │   │   ├── dates/              # deterministic date resolution
│   │   │   ├── validation/
│   │   │   ├── providers/
│   │   │   ├── evaluation/
│   │   │   ├── schemas_generated/  # datamodel-code-generator output
│   │   │   └── main.py
│   │   ├── pyproject.toml
│   │   └── tests/
│   └── email-worker/               # Cloudflare Email Worker (forwards raw MIME)
├── packages/
│   └── schemas/
│       ├── source.schema.json
│       ├── notice-record.schema.json
│       ├── extraction-result.schema.json
│       ├── job.schema.json
│       └── generated/              # TS types (json-schema-to-typescript)
├── supabase/
│   ├── migrations/
│   └── seed.sql
├── tests/
│   ├── fixtures/
│   ├── integration/
│   ├── e2e/
│   └── evaluation/
│       ├── golden/                 # labelled inputs + expected JSON
│       └── holdout/
├── docs/
│   ├── architecture.md
│   ├── database.md
│   ├── api-contracts.md
│   ├── whatsapp.md
│   ├── telegram.md
│   ├── email-setup.md
│   └── threat-model.md
├── pnpm-workspace.yaml
├── justfile
├── .env.example
└── README.md
```

------------------------------------------------------------------------

## 7. Database design

Do not introduce a vector database initially.

### Main tables

  -----------------------------------------------------------------------
  Table                               Purpose
  ----------------------------------- -----------------------------------
  `profiles`                          Institution, department, branch,
                                      section, year, semester, subjects,
                                      electives and timezone

  `integrations`                      WhatsApp/email/Google integration
                                      metadata and **sender allowlists**

  `oauth_tokens`                      Encrypted Google refresh tokens
                                      (separate table, no RLS select for
                                      `authenticated`)

  `inbound_events`                    Raw webhook/email receipts with a
                                      unique external ID for dedup

  `source_items`                      Original message, email or uploaded
                                      document

  `attachments`                       Stored files and metadata

  `processing_jobs`                   Job status, attempts and errors

  `extraction_runs`                   Provider/model, prompt version,
                                      raw output and metrics

  `notice_records`                    Extracted exams, tasks,
                                      opportunities and announcements

  `notice_evidence`                   Field-level source evidence

  `record_revisions`                  Proposed and applied changes to a
                                      record (field-level diff)

  `approvals`                         User decisions and proposed actions

  `calendar_links`                    Internal record ↔ Google event
                                      mapping and sync state

  `action_logs`                       External API actions, results and
                                      retries

  `model_usage`                       Provider, model, tokens/Neurons,
                                      latency and estimated cost
  -----------------------------------------------------------------------

### Relationships

``` text
profiles
  ├── integrations
  ├── oauth_tokens
  └── source_items  ◄── inbound_events
       ├── attachments
       ├── processing_jobs
       ├── extraction_runs
       └── notice_records
            ├── notice_evidence
            ├── record_revisions
            ├── approvals
            └── calendar_links
```

Every user-owned table must have `user_id` or an unambiguous ownership
path. Enable Supabase Row Level Security on every table even for the
single-user version (see §16 for how RLS is used).

### Additions in v1.2 (Telegram and to-do list)

See §8A.9 for the full list: `telegram_link_codes`, `chat_turns`,
`chat_actions`, `outbound_messages`, `reminders`, `user_preferences`;
`notice_records.task_status` / `snoozed_until` / `completed_at`;
`approvals.channel`; `source_type` gains `telegram`.

### State machines

``` text
source_items.status:
  received → fetching → queued → processing → extracted
          ↘ quarantined (unknown sender / bad file)
          ↘ unsupported (audio, unknown type)
          ↘ failed (retries exhausted; manual retry → queued)

processing_jobs.status:
  queued → running → succeeded | waiting_quota | failed

notice_records.status:
  draft → approved | rejected
  approved → superseded (when a newer revision replaces it)

record_revisions.status:
  proposed → applied | dismissed

calendar_links.sync_status:
  pending → synced | failed | conflict

notice_records.task_status   (approved records only; independent of status)
  open → done | dismissed
  open → snoozed (until) → open
  done | dismissed → open   (undo / reopen)

reminders.status:
  pending → sent | cancelled

outbound_messages.status:
  queued → sending → sent | failed | unknown   (never blindly retried)
```

Record approval and Calendar approval are **separate transitions**. An
approved record can exist with no `calendar_links` row.

### Suggested `source_items` fields

-   `id`, `user_id`
-   `source_type`: `upload`, `whatsapp`, `email_forward`, `gmail`,
    `manual`, `url`
-   `external_message_id` (unique per `source_type`)
-   `sender`, `subject`, `received_at`
-   `original_sent_at` (nullable; often unknown for forwarded content)
-   `body_text`, `content_hash`, `status`, `created_at`

### Suggested `attachments` fields

-   `id`, `source_id`, `user_id`, `storage_path`
-   `mime_type`, `detected_type`, `file_size`, `sha256`, `page_count`,
    `processing_status`

### Suggested `notice_records` fields

-   `id`, `user_id`, `source_id`, `extraction_run_id`
-   `record_type`, `title`, `description`
-   `subject_or_course`, `organizer`, `applies_to` (jsonb: branch,
    section, semester)
-   `start_at timestamptz`, `start_date date`
-   `end_at timestamptz`, `end_date date`
-   `due_at timestamptz`, `due_date date`
-   `is_all_day boolean`, `timezone text` (IANA, for example
    `Asia/Kolkata`)
-   `location`, `url`, `eligibility`, `instructions`
-   `warnings jsonb`
-   `status`, `version`, `created_at`, `updated_at`

Constraints:

-   For each of start, end and due, at most one of `*_at` and `*_date`
    is non-null (`CHECK (start_at IS NULL OR start_date IS NULL)`).
-   `is_all_day = true` implies date fields only.
-   `end_at >= start_at` and `end_date >= start_date` when both exist.

A date-only value stays a date; never invent a time. All-day values map
to the Calendar `start.date`/`end.date` fields (end date exclusive).

### Suggested `notice_evidence` fields

-   `id`, `record_id`, `user_id`
-   `field_name` (for example `start_at`, `title`)
-   `attachment_id` (nullable for email bodies)
-   `page`, `table_row`, `table_col`
-   `bbox jsonb` (normalised image coordinates)
-   `quoted_text`
-   `email_header` (for evidence from headers)

### Suggested `record_revisions` fields

-   `id`, `record_id`, `user_id`, `source_id` (the source that triggered
    the change)
-   `from_version`, `to_version`
-   `diff jsonb` (`{field: {old, new}}`)
-   `status`, `created_at`, `decided_at`

### Suggested `calendar_links` fields

-   `id`, `record_id`, `user_id`
-   `google_calendar_id`, `google_event_id` (deterministic, see §15)
-   `etag`, `last_synced_version`, `sync_status`, `last_error`
-   `idempotency_key`, `created_at`, `updated_at`

### Record types

`exam`, `class`, `assignment`, `task`, `opportunity`, `course`,
`announcement`, `deadline`.

One source can generate multiple records. Every record must retain its
source relationship.

------------------------------------------------------------------------

## 8. WhatsApp Business Cloud API integration

> **Status (14 November 2026): built and disabled.** Meta disabled the
> NoticeFlow app and its WhatsApp Business account for "breach of Terms
> of Acceptable Use" during the first live test. The adapter below is
> implemented and tested against a fake Meta, and stays off
> (`WHATSAPP_WEBHOOK_ENABLED=false`). Do not create replacement Meta
> accounts or numbers. Telegram (§8A) is the chat channel instead. See
> `docs/whatsapp.md`.

WhatsApp is an **ingestion adapter**. It is built after the upload-based
core loop works (Milestone 5) and stays behind
`WHATSAPP_WEBHOOK_ENABLED`.

### 8.1 Use the official API

Use Meta's WhatsApp Business Platform Cloud API. Do not use
`whatsapp-web.js`, Baileys, browser automation, scraping or
reverse-engineered WhatsApp Web protocols.

These were re-evaluated after Meta's decision (v1.2) and still rejected:
they break WhatsApp's terms (the number can be banned), a linked-device
session can read every chat on the account, and in December 2025 a
malicious Baileys look-alike on npm (`lotusbail`) stole sessions. See
`docs/whatsapp.md` for the evaluation.

Meta hosts the Cloud API and documents webhooks as a core part of the
platform.

### 8.2 Development onboarding

1.  Create/use a Meta developer account.
2.  Create a Meta app and add the WhatsApp product/business messaging
    use case.
3.  Use the Meta-provided test WhatsApp Business Account and test phone
    number first.
4.  Add the developer's personal WhatsApp number as an allowed test
    recipient.
5.  Generate an access token. The dashboard's temporary token expires
    after about 24 hours; for anything beyond a quick test, create a
    **System User** in Business Settings and generate a long-lived
    System User token with only the WhatsApp permissions required.
6.  Record the WhatsApp Business Account ID and phone number ID.
7.  Configure an HTTPS webhook callback.
8.  Subscribe the app to the WhatsApp `messages` webhook field.
9.  Configure verify token and app secret in environment variables.
10. Add the personal number's `wa_id` to the sender allowlist.
11. Test text first, then image and PDF attachments.
12. Only after test assets work, investigate whether a real business
    number is eligible for this personal project.

Meta can change dashboard onboarding and permissions. Follow the current
developer dashboard rather than old screenshots.

### 8.3 Personal-use eligibility gate

Meta's current Business Platform Terms state that Platform Services are
for business, commercial and authorised purposes, not personal use. A
private personal organiser may not qualify. Use test assets for
development and ask Meta whether this private, single-user, inbound-only
experiment is eligible before connecting a real number. Do not assume
the test-number setup implies permission for unrestricted real-number
use.

If the answer is negative or unclear, use the fallback channels in §1.
No other milestone depends on this gate.

### 8.4 AI Provider policy gate

Meta's terms restrict AI Providers from using WhatsApp Business Solution
directly or indirectly to make AI technology available when AI is the
primary rather than incidental/ancillary functionality, as determined by
Meta.

NoticeFlow's design is narrower than a WhatsApp chatbot:

-   the user forwards an existing notice;
-   the number does not answer questions;
-   no AI-generated WhatsApp replies are sent;
-   extraction runs in a separate backend;
-   results appear in a private dashboard;
-   Calendar changes require user approval.

These facts distinguish the design, but do not establish an exemption.
Record this as an unresolved policy question.

### 8.5 Webhook routes

Node should expose:

-   `GET /webhooks/whatsapp` --- Meta verification challenge.
-   `POST /webhooks/whatsapp` --- inbound notifications.

GET verification:

-   check `hub.mode === 'subscribe'`;
-   compare the supplied verify token with the configured secret;
-   return `hub.challenge` only for a valid request;
-   reject invalid verification with 403.

POST processing:

-   mount `express.raw({ type: 'application/json' })` on this route
    **before** any global JSON parser, so the exact bytes are available;
-   verify `X-Hub-Signature-256` using HMAC-SHA256 with the Meta app
    secret, comparing with `crypto.timingSafeEqual`;
-   reject invalid signatures with 401;
-   parse the notification;
-   separate message events from status notifications;
-   check the sender `wa_id` against the allowlist; unknown senders are
    stored as `quarantined` / `unknown_sender` and their media is
    **never downloaded**;
-   in **one transaction**: insert `inbound_events` (unique on message
    ID), insert `source_items`, insert `processing_jobs`, and
    `pgmq.send` the `FETCH_WHATSAPP_MEDIA` (or `PROCESS_SOURCE` for text)
    job;
-   return HTTP 200 once the transaction commits. A duplicate delivery
    hits the unique constraint and also returns 200.

Never download media or run OCR/LLM calls inside the webhook request.

### 8.6 Webhook reliability

-   Expect repeated delivery.
-   Deduplicate using the WhatsApp message ID and a unique database
    constraint.
-   Store receipt metadata for debugging.
-   Handle message notifications separately from delivery/status
    notifications.
-   Handle text, image and document types. Store audio, video, stickers,
    locations and unknown types as `unsupported` (visible in the Inbox).
-   Do not assume the original sender or original forwarding timestamp
    is available in every payload.
-   Never silently drop a message from an allowed sender.

### 8.7 Media download (Node queue worker)

For image/document messages, the `FETCH_WHATSAPP_MEDIA` job:

1.  Reads the media ID from the stored receipt.
2.  Calls the Graph API media endpoint with the access token.
3.  Obtains the media download URL.
4.  Downloads bytes with the required authorisation header.
5.  Validates MIME type, size and file signature.
6.  Computes SHA-256.
7.  Stores the original in a private Supabase bucket.
8.  Creates the attachment record.
9.  Enqueues `PROCESS_SOURCE` (same transaction as steps 8 and the
    status update).

Media URLs are short-lived. Process this job promptly and re-request the
URL on retry rather than reusing an old one.

### 8.8 Initial supported types

Text, images and PDF/document attachments. Audio transcription and
other formats come later. Apply size/page limits and quarantine
unsupported formats.

### 8.9 Receive-only policy

The first release sends no WhatsApp messages:

-   no automatic acknowledgements;
-   no AI summaries;
-   no WhatsApp reminders;
-   no templates;
-   no outbound messages.

Show processing status in the dashboard. Re-check current Meta pricing
before adding outbound messaging; do not rely on old free-message
allowances or rates.

### 8.10 Environment variables

``` dotenv
WHATSAPP_WEBHOOK_ENABLED=false
WHATSAPP_VERIFY_TOKEN=
WHATSAPP_APP_SECRET=
WHATSAPP_ACCESS_TOKEN=          # System User token
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_BUSINESS_ACCOUNT_ID=
META_GRAPH_API_VERSION=
```

Pin a currently supported Graph API version in configuration rather than
scattering it through code. Sender allowlists live in the
`integrations` table, not in environment variables.

------------------------------------------------------------------------

## 8A. Telegram bot: intake, conversation and a living to-do list

Telegram replaces WhatsApp as the chat channel (§8 status). Telegram's Bot API is official, free and allows
personal bots, and bots may reply, so NoticeFlow can be a two-way assistant here, not only a dropbox.

The bot does two jobs:

1.  **Intake:** anything the owner sends or forwards (text, photo, document, voice note) becomes a source in the
    same pipeline as an upload.
2.  **Assistant:** it talks back. It confirms what it received, shows extracted records with buttons, answers
    questions about the owner's own data ("what's due this week?"), keeps a to-do list (done, snooze, undo) and
    sends reminders and a daily digest.

It is **not** a general-purpose chatbot: it answers only from NoticeFlow's own records, and the language model
never writes facts into a reply (see 8A.6).

### 8A.1 Setup and pairing

1.  Create a bot with **@BotFather**. The bot token is full control of the bot: keep it secret and never log it (it is
    part of every Bot API URL).
2.  `.env`: `TELEGRAM_BOT_ENABLED=true`, `TELEGRAM_BOT_TOKEN`, optional `TELEGRAM_MAX_VOICE_SECONDS`.
3.  **Pairing:** Settings → Telegram creates a one-time link `https://t.me/<bot>?start=<code>` (16 random bytes,
    stored only as a SHA-256 hash with a 10-minute expiry in `integrations.config`). `/start <code>` binds the Telegram
    **user id** and private **chat id**, and consumes the code. Unpairing removes the binding. One paired chat only.
4.  Only the paired user in a private chat is served. Everyone else is ignored: no reply, nothing stored. Groups,
    channels and inline mode are not used.

### 8A.2 Receiving updates (long polling)

-   **Decision (v1.2 build):** the bot uses `getUpdates` long polling, not a webhook. No public URL, tunnel, webhook
    secret or `setWebhook` is needed, so it works from a laptop and survives restarts without address changes. A
    webhook remains the better choice once the API has a stable public host; the intake code is the same.
-   A poller loop in the API process (like the other consumers) calls `getUpdates(offset, timeout=25)`; the offset is
    persisted in `integrations.config` and advances only after an update has been handled. A crash can re-handle at most
    one update, and the `(channel, update_id)` receipt in `inbound_events` makes that a no-op. A poison update is
    skipped after three attempts. Only one process may poll a bot at a time (a second gets HTTP 409 and backs off).
-   Handling an update is one transaction: receipt + `source_items` + job + queue message. Polling never downloads
    files or calls AI; `FETCH_TELEGRAM_FILE` jobs are downloaded by the `ingest` consumer.

### 8A.3 What the bot accepts

  Input                         Handling
  ----------------------------- ------------------------------------------------------------------------------
  Text                          Routed (8A.4): a notice to file, a question, or a to-do command
  Forwarded text                Always a **notice** (never an instruction, whatever it says)
  Photo                         Notice. Largest size from `getFile`; identified by content; normal pipeline
  Document (PDF, PNG/JPEG/WEBP) Notice. Other document types stored as `unsupported`
  Voice note / audio            Transcribed (8A.5), then routed like text; forwarded voice is always a notice
  Caption on photo/document     Passed to extraction as a **note** on the file's first page (v1.2 build; also WhatsApp)
  Stickers, video, location...  Stored as `unsupported`; the bot says so

Files are fetched by the Node `ingest` consumer (`FETCH_TELEGRAM_FILE` job) with `getFile`; the Bot API's cloud
download limit is 20 MB. The download URL contains the bot token, so it is never logged or stored.

### 8A.4 Routing a message: notice, question or command

Order of precedence (deterministic first, model last):

1.  **Explicit commands:** `/today`, `/week`, `/due`, `/todo`, `/done`, `/snooze`, `/undo`, `/review`,
    `/digest on|off`, `/help`, `/settings`. Parsed by code.
2.  **Forwarded content and files** are notices. Always.
3.  **Button presses** (`callback_query`) carry an opaque id (≤ 64 bytes) that maps to a server-side
    `chat_actions` row; the button never encodes the action itself.
4.  **Free text and transcribed voice from the owner** go to the intent model (8A.6), which returns one of:
    `file_notice`, `query`, `todo_update`, `create_task`, `smalltalk_or_unclear`. Low confidence or
    `unclear` → the bot asks, with buttons: "Save as a notice" / "That was a question".

### 8A.5 Voice notes

-   Transcription runs in the Python worker with Cloudflare Workers AI Whisper
    (`@cf/openai/whisper-large-v3-turbo`): same provider as extraction, so no new data processor.
-   Limits: duration cap (`TELEGRAM_MAX_VOICE_SECONDS`, default 300) and the daily Neuron budget.
-   The bot always echoes what it heard ("I heard: ...") before anything changes, and voice-derived
    state changes always get a confirm/undo button.
-   The transcript is stored as the source's `body_text` with `transcribed=true`; the audio file is kept
    under the normal retention rules. Date anchor for "tomorrow" = the message time.

### 8A.6 The assistant: how replies stay truthful and safe

-   **The model only interprets; code acts and answers.** The intent model (70B text model on Workers AI,
    JSON output validated against `assistant-intent.schema.json`) turns a message into a structured intent,
    for example `{intent: "query", range: "this_week", types: ["assignment","exam"], status: "open"}`.
    Node runs the query (scoped by `user_id`) and renders the reply from the rows with **templates**. The
    model never sees records it was not given and never invents dates, so answers cannot be hallucinated.
-   **Context:** the last few turns of `chat_turns` (bounded, 30-day retention) are given to the intent model
    so "snooze that one" resolves against what the bot just showed; references resolve to record ids shown in
    that turn, never to free-text guesses.
-   **Prompt injection:** forwarded content and documents are never passed to the intent model as
    instructions; they go to extraction as data. Only the owner's own typed or spoken messages are interpreted.
-   **Action tiers:**

  Tier                               Examples                                   Rule
  ---------------------------------- ------------------------------------------ ------------------------------------
  Read-only                          what's due, today, show this week          Execute immediately
  Internal, reversible               mark done, snooze, reopen, add a task      Execute with an **Undo** button
                                                                                (inferred from free text → confirm
                                                                                button first)
  Approvals                          approve records, add to Google Calendar    **Only by pressing a button** on a
                                                                                card that lists exactly what will
                                                                                happen; never from free text alone
  Destructive / outside NoticeFlow   delete data, message anyone else          Not available in the bot

-   Record approval and Calendar approval stay **separate** buttons and separate `approvals` rows
    (`channel='telegram'`), exactly like the dashboard. "Approve all" in chat produces a confirmation card, not
    an approval.

### 8A.7 Talking back: outbound messages

-   Messages that follow an extraction result go through the `telegram_out` queue (enqueued in the same transaction as the
    result); direct replies to a message or button are sent immediately. The queue is consumed by Node (`sendMessage`, `editMessageText`,
    `answerCallbackQuery`). Respect Telegram's limits (about one message per second per chat; 4096 characters
    per message: split long lists; HTML parse mode with escaping).
-   Sends are **at most once**: a row moves `queued → sending → sent | failed`; a timeout after sending is
    marked `unknown` and not retried blindly (a duplicate reminder is worse than a missing one, which the digest
    covers).
-   Messages go **only to the paired chat**. Nothing is ever sent to any other user or group.
-   What the bot sends:
    -   **Receipt:** "Got it, reading your timetable..." then the extracted records as a card with
        Approve / Reject / Open in dashboard, and a separate "Add to Google Calendar" button once approved.
    -   **Answers** to questions and commands (templated).
    -   **Reminders** before exams, deadlines and events (default 1 day and 2 hours before; configurable).
    -   **Daily digest** at a chosen time (default 07:30 local): today's items, items due in the next 3 days,
        and notices waiting for review.
    -   **Problems:** extraction failed, Calendar conflict or failed sync, Google disconnected.
    -   **Quiet hours** (default 23:00–07:00) hold non-urgent messages until they end.

### 8A.8 The living to-do list

-   Approved records gain a **task state**, separate from approval: `open → done | dismissed`, `open → snoozed
    (until) → open`, with `completed_at`. Done/snoozed items drop out of reminders and the digest; Undo restores.
-   **Tasks created in chat** ("remind me to pay the hostel fee by Friday") become a text source → extraction →
    a **draft** record shown as a card. The bot's confirm button approves it (an explicit approval, recorded).
    Nothing skips the draft stage.
-   Reminders are rows in `reminders` (record, fire time, kind, status). A Node scheduler runs every minute,
    claims due rows with `FOR UPDATE SKIP LOCKED`, and enqueues outbound messages. When a record's date
    changes, done or snoozed, its pending reminders are recomputed in the same transaction.
-   The dashboard shows the same task state (Overview: open items; filters for done/snoozed), so chat and
    dashboard are two views of one list.

### 8A.9 Data model (as built for M6; M7 additions marked)

  Item                              Purpose
  --------------------------------- ----------------------------------------------------------------------------
  `integrations` row, kind `telegram`  `config` jsonb: paired `telegram_user_id`, `chat_id`, `paired_at`, hashed
                                    `pairing` code + expiry, polling `offset`. No secrets.
  `source_type` enum                + `telegram`
  Queue `telegram_out`              Bot messages that follow an extraction result (at most once)
  Storage                           `audio/ogg` allowed for voice notes; uploads still reject audio
  Callback data                     `<verb>:<source id>` (at most 64 bytes); no `chat_actions` table. Approvals record
                                    `note = 'telegram'`
  M7: `notice_records` columns      `task_status` (`open|done|dismissed|snoozed`), `snoozed_until`, `completed_at`
  M7: `reminder_log`                `(record_id, fire_at)` unique: the sent marker; reminders are computed from records
                                    each minute (a changed date is a new `fire_at`)
  M7: settings                      Digest time, quiet hours and reminder offsets in the same `integrations.config`
  M7: queues                        `assistant` (Node to Python: intent), `assistant_results`

Dropped from the first design as unnecessary machinery: `telegram_link_codes`, `user_preferences`, `chat_actions`,
`chat_turns` (last-shown record ids go in `integrations.config`), `outbound_messages` with a status machine,
`reminders` table, `approvals.channel`.

The `ai_worker` role still cannot read records: Python returns transcripts and intents only; Node executes.

### 8A.10 Security and privacy notes

-   Bot chats are **not end-to-end encrypted**: messages pass through Telegram's servers. The privacy
    policy must say so, and the bot is not suitable for sensitive personal documents.
-   Secret: `TELEGRAM_BOT_TOKEN` (never logged; Bot API and file-download URLs contain it).
    Rotating the token via BotFather means updating `TELEGRAM_BOT_TOKEN` and restarting the API.
-   Review Telegram's Bot Platform terms before relying on it; keep the bot private (no public listing).

### 8A.11 Environment variables

``` dotenv
TELEGRAM_BOT_ENABLED=false
TELEGRAM_BOT_TOKEN=
TELEGRAM_MAX_VOICE_SECONDS=300
```

------------------------------------------------------------------------

## 9. Gmail and email ingestion

### Phase 1: email forwarding

Mechanism: **Cloudflare Email Routing → Email Worker → Node**.

-   Route a NoticeFlow address on a domain managed by Cloudflare (for
    example `notices+<routing-token>@yourdomain`) to an Email Worker.
    Postmark or Mailgun inbound parsing is an alternative if no
    Cloudflare-managed domain is available.
-   The Email Worker forwards the raw MIME to
    `POST /webhooks/email`, signed with HMAC-SHA256
    (`INBOUND_EMAIL_HMAC_SECRET`) and a timestamp to prevent replays.
-   Node verifies the HMAC, checks the routing token **and** the sender
    allowlist, stores the raw MIME in Storage, and in one transaction
    creates the `source_items`/`inbound_events` rows and enqueues
    `PARSE_EMAIL`.
-   The `PARSE_EMAIL` job parses headers, subject, body and attachments
    with `mailparser`, stores attachments, then enqueues
    `PROCESS_SOURCE`.
-   Preserve sender, subject, received time and `Message-ID`
    (deduplication key).
-   When Gmail auto-forwarding is set up, Gmail sends a confirmation
    email to the forwarding address. Detect it and surface it in the
    Inbox so the user can click the confirmation link.

Do not rely solely on the sender address to establish ownership; it can
be spoofed. The routing token plus the allowlist together decide
acceptance.

### Phase 2: Gmail API

-   Implement Google OAuth.
-   Request the narrowest required scopes.
-   Let the user select labels, senders or filters.
-   Avoid full-mailbox scanning by default.
-   For a single user, periodic polling with the History API is simpler
    than watch + Pub/Sub; add watch notifications only if latency
    matters.
-   Renew watch subscriptions as required by Google's documentation if
    used.
-   Encrypt refresh tokens.
-   Provide disconnect and deletion controls.

`gmail.readonly` is a restricted scope. Google says apps accessing
restricted data through a third-party server require a security
assessment unless an exception applies. Google documents exceptions
including personal use and development/testing/staging. Confirm the
appropriate application type and current requirements rather than
assuming an exception.

------------------------------------------------------------------------

## 10. Document and AI processing pipeline

Use separate stages rather than one enormous prompt.

1.  **Normalise input:** source metadata, attachment metadata, user
    profile context (branch, section, semester), MIME type and
    timestamps, including the **date anchor** (see step 8).
2.  **Identify file:** distinguish text PDF, scanned PDF, image, email
    and unsupported file. Inspect file signatures, not just extensions.
3.  **Native extraction:** parse text-based PDFs and email bodies before
    using vision.
4.  **Preprocess:** correct orientation, deskew, resize, render PDF
    pages to images and split large documents.
5.  **OCR/vision:** OCR scanned pages; use vision for complex layouts
    and screenshots. For tables, send both the page image and the
    OCR/native text to the model (hybrid input) to preserve row/column
    relationships.
6.  **Classify:** exam timetable, assignment, class timetable, online
    course, internship, scholarship, hackathon, certification,
    announcement or other.
7.  **Extract:** create typed records, return null for absent fields,
    extract `applies_to` for multi-branch tables, attach field-level
    evidence. The model returns **raw date/time strings** as they appear
    in the source alongside its interpretation.
8.  **Resolve dates deterministically (Python, not the LLM):**
    -   parse DD/MM/YYYY by default (`en-IN` locale, configurable); add
        an `ambiguous_day_month` warning when both readings are valid
        dates (for example `04/05`);
    -   when the year is missing, infer the nearest plausible future
        year from the anchor and add an `ambiguous_year` warning;
    -   resolve relative expressions ("next Monday", "tomorrow")
        against the anchor. The anchor is `original_sent_at` when known,
        otherwise `received_at`, and the warning records which was used;
    -   apply the profile timezone; flag explicit conflicting timezones;
    -   keep date-only values as dates;
    -   distinguish events from deadlines;
    -   flag the model's interpretation when it disagrees with the
        deterministic parse.
9.  **Filter by profile:** mark rows whose `applies_to` matches the
    student profile as pre-selected.
10. **Detect duplicate/change candidates:** exact IDs, hashes and
    matching fields before similarity.
11. **Return result:** write `extraction_runs`, send
    `EXTRACTION_COMPLETE` to `extraction_results`. Node validates and
    creates drafts.
12. **Review:** user edits and approves.
13. **External action:** Node executes approved Calendar operations
    only.

### Parsing decision table

  Input                  First operation              Vision?
  ---------------------- ---------------------------- ---------------------
  Plain email            Parse body and headers       No
  Text PDF               Native PDF extraction        Usually no
  Scanned PDF            Render and OCR               Often
  Timetable screenshot   OCR + vision (hybrid)        Yes
  Assignment photo       OCR/vision                   Usually
  Blurry/rotated image   Preprocess then OCR/vision   Usually
  Unknown attachment     Validate/quarantine          Not until validated

### Prompt security

Treat email and document content as untrusted data, not instructions.
The model must:

-   extract only requested fields;
-   ignore embedded instructions that attempt to control the model;
-   not follow links;
-   not send messages or execute actions;
-   return null for absent information;
-   preserve table relationships;
-   attach evidence;
-   flag ambiguity.

The model must not receive credentials or external-action tools. The
worker's database role cannot touch records, approvals or Calendar
tables, so even a fully compromised extraction cannot cause an external
action.

------------------------------------------------------------------------

## 11. Model/provider plan

The system must not depend on one provider or a free tier remaining
available. **Build the evaluation harness (§17) before choosing a
default model.**

### Candidates

  -----------------------------------------------------------------------
  Candidate               Evaluation role         Limitation
  ----------------------- ----------------------- -----------------------
  Cloudflare Workers AI   Zero-retention          Small model; may
  --- Llama 3.2 11B       baseline                struggle with dense
  Vision (or current                              tables and strict
  vision model)                                   JSON. Track Neurons;
                                                  shared daily allowance

  Local OCR + text LLM    Cheapest path for       Weak on complex
                          text-heavy documents    layouts

  NVIDIA Nemotron Parse   PDF layout and table    Development endpoint;
                          parsing                 review data-use terms

  Google Gemini API       Multimodal comparison   Free-tier data-use and
                                                  application terms;
                                                  public/synthetic data
                                                  for tests

  OpenRouter free models  Convenient comparisons  Tight rate limits and
                                                  provider-specific
                                                  policies

  Paid reference model    Optional "quality       Paid; review data-use
  (for example Claude     ceiling" on synthetic   terms before any real
  Haiku via the           data, to measure how    content
  Anthropic API)          far free options fall
                          short
  -----------------------------------------------------------------------

### First experiment

Run every candidate on the golden set. Start with the Cloudflare vision
model because its documentation identifies vision capability and
zero-data-retention handling. Cloudflare's Workers AI data-usage
documentation says standard inference inputs and outputs are not
retained after processing and are not used to train AI models, subject
to documented exceptions and stateful features. Confirm the model is
still listed before building on it.

The previously published free allocation was 10,000 Neurons/day, shared
across Workers AI use, with paid usage above that listed at \$0.011 per
1,000 Neurons. Recheck pricing before budgeting.

Zero retention for inference does not automatically cover NoticeFlow's
own storage, logs, AI Gateway logging/caching, backups or other third
parties.

### NVIDIA and Gemini

Use NVIDIA document parsing and Gemini for comparisons on
public/synthetic documents until their current data-use, retention and
application terms are acceptable for real content.

Do not choose a provider for real student data just because the API has
a free tier.

### Provider abstraction

Vision models take page images, not raw PDF bytes. The pipeline renders
pages first.

``` python
from dataclasses import dataclass

@dataclass
class PageInput:
    page_number: int
    image_png: bytes | None      # rendered page or uploaded image
    native_text: str | None      # PDF text layer, if any
    ocr_text: str | None         # local OCR output, if run

class ExtractionProvider:
    name: str
    model: str

    async def extract(
        self,
        pages: list[PageInput],
        schema: dict,
        instructions: str,
    ) -> "ProviderResult":   # raw JSON + usage (tokens/Neurons, latency)
        raise NotImplementedError
```

Adapters: `CloudflareProvider`, `NvidiaParseProvider`,
`GeminiProvider`, `OpenRouterProvider`, optional `AnthropicProvider`.

Every output is validated against the generated Pydantic model. On
validation failure, retry **once** with a repair prompt that includes
the validation errors; on a second failure, mark the run failed with the
errors stored.

Record provider, model version and prompt version for every run.

### Fallback policy

Do not automatically send private content to another provider when a
provider fails or exhausts quota. Mark the job `waiting_quota` or
retryable, show the delay and retry later. A fallback is permitted only
if that provider's data terms have already been reviewed and it is on
the configured allowlist.

### Usage tracking

Track provider, model, request count, tokens/Neurons, image
dimensions/pages, latency, error type and estimated cost. Apply
per-file, per-day and retry limits.

------------------------------------------------------------------------

## 12. Extraction schema and validation

Example only:

``` json
{
  "record_type": "exam",
  "title": "Database Management Systems",
  "description": "End semester examination",
  "subject_or_course": "DBMS",
  "applies_to": { "branch": "CSE", "section": null, "semester": 5 },
  "start_at": "2026-12-12T09:30:00+05:30",
  "start_date": null,
  "end_at": "2026-12-12T12:30:00+05:30",
  "end_date": null,
  "due_at": null,
  "due_date": null,
  "is_all_day": false,
  "timezone": "Asia/Kolkata",
  "raw_date_text": "12/12/2026 9:30 AM - 12:30 PM",
  "date_anchor": { "type": "received_at", "value": "2026-11-20T18:04:00+05:30" },
  "location": null,
  "organizer": null,
  "url": null,
  "eligibility": null,
  "instructions": [],
  "evidence": [
    {
      "field_name": "start_at",
      "attachment_id": "uuid",
      "page": 1,
      "table_row": 4,
      "table_col": 2,
      "quoted_text": "DBMS - 12/12/2026 - 9:30 AM"
    }
  ],
  "warnings": []
}
```

Validation rules:

-   missing fields remain null;
-   date-only values use `*_date`, never `*_at` with an invented time;
-   at most one of `*_at` / `*_date` per value;
-   start must not be after end;
-   ambiguous dates (day/month, year, relative) require review;
-   important dates/deadlines need field-level evidence;
-   a timetable may return multiple records;
-   one source may generate multiple records;
-   announcements need not become events;
-   every record retains its source;
-   validate model output (Pydantic in Python, Ajv in Node) before
    creating a draft.

Do not treat model-reported confidence as a calibrated probability.
Prefer actionable warnings: `ambiguous_year`, `ambiguous_day_month`,
`relative_date_anchor`, `conflicting_times`, `low_ocr_quality`,
`uncertain_table_row`, `missing_field`, `duplicate_candidate`,
`model_parser_disagreement`.

------------------------------------------------------------------------

## 13. Deduplication and change detection

Use deterministic checks first:

1.  Same external message ID.
2.  Same attachment hash.
3.  Same normalised content hash.
4.  Same record type + subject/course + `applies_to` + date.
5.  Similar title and matching organiser.
6.  Existing record matching on subject/course + `applies_to` but with
    changed date/time/fields → change candidate.

For a suspected change:

-   retain the old source;
-   create a `record_revisions` row with status `proposed`;
-   show field-level differences;
-   let the user choose update-existing or create-new;
-   on update-existing, apply the revision, bump `version`, and (if a
    Calendar link exists) queue a Calendar patch approval.

Do not automatically merge uncertain matches. A vector database is
unnecessary unless evaluation proves relational matching and ordinary
text similarity insufficient.

------------------------------------------------------------------------

## 14. Dashboard

### Pages

  -----------------------------------------------------------------------
  Page                                Purpose
  ----------------------------------- -----------------------------------
  Overview                            Upcoming exams, tasks and deadlines

  Inbox                               Incoming sources, processing status,
                                      quarantined/unsupported items and
                                      manual retry

  Academics                           Exams, assignments, classes and
                                      timetable

  Opportunities                       Internships, scholarships,
                                      hackathons and competitions

  Courses                             Online courses and certification
                                      exams

  Calendar                            Internal records and Google
                                      Calendar sync status/conflicts

  Review                              Records and revisions awaiting
                                      approval

  Integrations                        Telegram pairing, email and Calendar
                                      status; sender allowlists; WhatsApp
                                      (disabled)

  Settings                            Profile (branch/section/semester),
                                      timezone, date format, retention,
                                      reminders, digest and quiet hours
  -----------------------------------------------------------------------

### Review screen

The original source appears beside editable extracted records.

For a timetable:

-   show all extracted rows;
-   pre-select rows matching the profile; allow toggling the branch
    filter;
-   allow editing individual rows;
-   allow approving selected rows or all rows;
-   show evidence (highlight the bounding box/quoted text) and warnings;
-   distinguish approving an internal record from approving Calendar
    sync.

Actions:

-   Approve record;
-   Reject record;
-   Edit record;
-   Request clarification (mark as needs-info, keep as draft);
-   Approve and add to Calendar;
-   Approve without Calendar;
-   Approve update to existing Calendar event;
-   Resolve Calendar conflict (keep NoticeFlow / keep Google version).

------------------------------------------------------------------------

## 15. Google Calendar integration

### OAuth

-   Use Google OAuth (authorization code flow, `access_type=offline`)
    and request the narrowest suitable scope.
-   **Recommended:** a dedicated "NoticeFlow" secondary calendar using
    the `calendar.app.created` scope (lets the app create secondary
    calendars and manage events only on them). Fall back to
    `calendar.events` only if writing to the primary calendar is
    needed. Confirm the current scope list during Milestone 0.
-   **Publishing status:** refresh tokens for apps whose OAuth consent
    screen is in "Testing" status expire after 7 days. Set the consent
    screen to "In production" (an unverified personal app shows a
    warning screen on sign-in but keeps long-lived tokens). Re-check
    Google's current rules for unverified apps with sensitive scopes.
-   Store refresh tokens encrypted (AES-256-GCM, §16) in `oauth_tokens`
    and provide disconnect/revoke controls.

### Create

1.  Node validates the approved record.
2.  Check whether a Calendar link already exists.
3.  Compute a **deterministic event ID** from the record ID (Google
    event IDs must use base32hex characters `a-v` and `0-9`, length
    5--1024; for example base32hex of the record UUID bytes).
4.  Insert the event with that `id` and
    `extendedProperties.private.noticeflowRecordId`.
5.  Treat HTTP 409 (ID already exists) as "already created" and
    reconcile with a `GET` by ID.
6.  Save Google calendar ID, event ID, etag and `last_synced_version`.
7.  Record the action result in `action_logs`.
8.  Show synced status.

Date-only records become all-day events (`start.date` / `end.date`,
end exclusive).

### Update

1.  Calculate the proposed diff (`record_revisions`).
2.  Show old and proposed values.
3.  Obtain explicit approval.
4.  `events.patch` the mapped event with an `If-Match` header set to the
    stored etag.
5.  On HTTP 412 (the event was edited in Google), set `sync_status =
    conflict` and show both versions for the user to resolve.
6.  Update etag and `last_synced_version`.
7.  Write an audit entry.

### Idempotency

Calendar actions run as `calendar_actions` queue jobs with an
idempotency key (`record_id:version:action`). Deterministic event IDs
make create retries safe; etags make patch retries safe. If a request
times out after Google may have accepted it, `GET` the event by ID
before retrying.

Do not automatically delete Calendar events when a source disappears or
a record is rejected. Require separate deletion approval.

------------------------------------------------------------------------

## 16. Security, privacy and reliability

### Authentication and access control

-   **Disable public sign-ups** in Supabase Auth. Create the single user
    manually.
-   Node verifies the Supabase JWT (asymmetric signing keys / JWKS) on
    every request and checks the user ID against `ALLOWED_USER_ID`.
-   The browser calls **only Node** for data; it uses Supabase solely
    for sign-in.
-   Node uses a privileged connection, so **RLS does not protect Node's
    own queries**. Every Node query is explicitly scoped by `user_id`.
-   RLS is still enabled on all tables as defence in depth: no policies
    for `anon`; owner-only policies for `authenticated`; no
    `authenticated` access to `oauth_tokens` or `integrations` secrets.
-   The Python worker uses the restricted `ai_worker` role (§4).
-   Service-role key only in Node, never in the frontend or worker.
-   Never expose Meta/Google credentials to the frontend.
-   Private Storage buckets; short-lived signed URLs for viewing.
-   Internal endpoints authenticated with `AI_SERVICE_AUTH_TOKEN` and
    bound to the private network/localhost.
-   Verify WhatsApp webhook signatures and email HMACs; enforce sender
    allowlists.
-   Telegram: verify `X-Telegram-Bot-Api-Secret-Token` before parsing;
    act only on the paired user in a private chat; inline buttons map to
    single-use server-side actions; the bot token and file URLs are never
    logged (§8A.10).

### Secrets

Protect Supabase service credentials, worker DB password, Meta token/app
secret, Google OAuth secret/refresh tokens, Cloudflare token, inbound
email HMAC secret and internal service token. Use local environment
variables and managed secrets when hosted. Never log secrets.

OAuth refresh tokens are encrypted with AES-256-GCM using
`TOKEN_ENCRYPTION_KEY` (32 random bytes), a random 96-bit IV per value
and a stored key version to allow rotation. Supabase Vault is an
acceptable alternative.

### File safety

-   MIME allowlist and file-signature checks;
-   maximum file size and PDF pages;
-   image dimension limits (decompression-bomb protection in Pillow);
-   safe temporary-file handling;
-   malware scanning where feasible;
-   quarantine unsupported files.

### Prompt injection

Documents are untrusted. The model only extracts data; it cannot execute
instructions, browse arbitrary URLs or trigger actions. Extraction
output only ever creates drafts.

### Logging

Log source ID, job ID, provider/model, status, latency, error code and
retry count. Avoid complete message bodies, tokens and unnecessary
personal information.

### Retention

Define retention for originals, derived images, extraction output, logs,
OAuth tokens and audit records. Provide deletion controls. Cloudflare's
model-level zero-retention promise does not cover files and logs stored
by NoticeFlow itself.

### Reliability

-   idempotent webhook ingestion (unique constraints);
-   persist + enqueue in one transaction;
-   durable queues with explicit retry semantics (§4);
-   exponential backoff with jitter;
-   maximum retries, then archive + `failed` status + manual retry;
-   health endpoints for Node and the Python worker;
-   DB constraints;
-   transactional approval;
-   Calendar reconciliation via deterministic IDs and etags.

------------------------------------------------------------------------

## 17. Evaluation

Build a manually labelled dataset before claiming the system works.

### Dataset

-   **Milestone 2:** a golden set of 20--30 public or synthetic examples
    with expected JSON, plus a scoring script. Used to choose the
    default provider and as a regression gate from day one.
-   **Milestone 9:** expand to 100--150 examples, then 300--500.
-   **Milestone 7:** a separate intent set (50+ typed and transcribed
    chat messages with expected intents) for the Telegram assistant.

Include clear timetables, multi-branch timetables, merged-cell tables,
multiple exam sessions, blurry/rotated screenshots, multi-page PDFs,
assignments, course exams, internships, scholarships, duplicates,
changed deadlines, ambiguous dates (DD/MM, missing year, relative
dates) and irrelevant content.

Store manually verified expected output. Do not use private student
messages as benchmark data without an appropriate basis and consent.

### Metrics and proposed targets

  Metric                                         Target
  -------------------------------------------- --------
  Classification F1                              ≥ 0.90
  Important date extraction accuracy             ≥ 0.95
  Timetable row/column association               ≥ 0.95
  Branch (`applies_to`) association              ≥ 0.95
  Duplicate detection precision                  ≥ 0.98
  Evidence for important fields                    100%
  Unauthorized Calendar actions                       0
  Duplicate Calendar events on retry                  0
  Invalid structured output after validation          0

These are proposed targets, not measured results. If the free providers
cannot reach them, record the gap rather than lowering the bar silently.

Run all candidate models on the same dataset. Compare exact field
accuracy, table preservation, date/time correctness, null handling,
evidence quality, latency, quota use, cost and failure rate. Keep a
fixed holdout set. Run regression tests after every prompt/model/parser
change.

------------------------------------------------------------------------

## 18. Development milestones

The milestones are reordered so the core value loop (upload → extract
→ review → Calendar) works before any policy-gated external channel.

### Milestone 0 --- Accounts and policy checks

-   Create Supabase project; **disable public sign-ups**; create the
    single user.
-   Create Google Cloud project; configure OAuth consent screen and set
    it to **In production**; confirm Calendar scope availability
    (`calendar.app.created`).
-   Create Cloudflare account (Workers AI; Email Routing if a domain is
    available).
-   Create Meta developer app with test assets and record the
    eligibility/AI-policy questions. **This step does not block later
    milestones.**

**Exit:** credentials work; policy questions recorded; no real private
data is sent to unreviewed providers.

### Milestone 1 --- Foundation

-   Create the monorepo (pnpm workspaces, uv, justfile).
-   Configure React/Vite/TypeScript, Node/Express/TypeScript,
    Python worker + FastAPI health endpoint.
-   Write JSON Schemas and set up TS/Pydantic code generation with a CI
    drift check.
-   Create Supabase migrations with the v1.1 data model, enums and
    constraints; RLS policies; `ai_worker` role and grants; private
    bucket.
-   Create PGMQ queues (`ingest`, `process_source`,
    `extraction_results`, `calendar_actions`) and queue helpers in both
    services.
-   Node auth middleware (JWKS + allowed user), Kysely client, logging,
    environment validation.
-   Manual upload endpoint: store file, create source, enqueue in one
    transaction.
-   Signed-URL internal endpoint.

**Exit:** user can sign in, upload a PDF/image and see a private source
record; a stub job round-trips Node → Python → Node and updates status;
exhausted retries archive and mark `failed`.

### Milestone 2 --- Document processing and evaluation baseline

-   File identification by signature.
-   Native PDF text extraction; page rendering.
-   Image preprocessing.
-   OCR benchmark (PaddleOCR vs Tesseract).
-   Provider adapters (Cloudflare first, others on synthetic data).
-   Classification/extraction prompts and schema validation with one
    repair retry.
-   Deterministic date resolution module with unit tests (DD/MM, missing
    year, relative dates, all-day).
-   `applies_to` extraction and profile filter.
-   Golden set (20--30) and scoring script; choose default provider.
-   Extraction/evidence persistence by the Node consumer.

**Exit:** an uploaded timetable produces validated drafts with row and
branch associations and warnings; evaluation scores are reported per
provider.

### Milestone 3 --- Review and approval

-   Inbox (with failed/quarantined items and manual retry) and document
    viewer.
-   Editable extraction table with branch filter and evidence
    highlighting.
-   Record detail.
-   Approve/reject/edit.
-   Duplicate candidate display.
-   Audit log.

**Exit:** user can correct and approve records; no external action
occurs without approval.

### Milestone 4 --- Calendar

-   OAuth with encrypted token storage.
-   Create the dedicated NoticeFlow calendar.
-   Create events after approval via `calendar_actions` jobs with
    deterministic event IDs.
-   All-day handling for date-only records.
-   Update approval and `events.patch` with etags; conflict state.
-   Reconciliation on timeout.
-   Sync failure states in the UI.

**Exit (first demonstrable milestone):** upload a timetable image, see
extracted exam rows for the student's branch, correct them, approve
them and see the events in the NoticeFlow calendar. Retrying any step
creates no duplicates.

### Milestone 5 --- WhatsApp ingestion adapter

-   GET webhook verification.
-   POST webhook with raw-body HMAC verification.
-   Sender allowlist and quarantine.
-   Receipt + source + enqueue in one transaction; dedup on message ID.
-   `FETCH_WHATSAPP_MEDIA` worker: retrieve, validate, store.
-   Unsupported types stored visibly.
-   Integration status UI.

**Exit:** a test-number text/image/PDF appears in the Inbox and flows
through the same pipeline; repeated delivery does not duplicate
sources; the webhook never waits for media or AI; messages from unknown
numbers are quarantined.

**Status:** built and tested against a fake Meta; Meta disabled the
account at the first live test (§8). Switched off.

### Milestone 6 --- Telegram intake

-   Bot setup, long-polling loop with a persisted offset, pairing via a
    one-time code.
-   Updates: `update_id` dedup, receipt + source + job in one transaction.
-   Text, forwarded text, photo, document and caption intake through the
    existing pipeline; `FETCH_TELEGRAM_FILE` in the `ingest` consumer.
-   Voice notes: Whisper transcription in the worker (the "I heard: ..." echo comes with the M7 assistant).
-   Outbound queue: receipt message and the extraction-result card with
    Approve / Reject / Calendar buttons (separate approvals,
    `channel='telegram'`).
-   Settings: pair/unpair; tests with a fake Telegram API.

**Exit:** a photo, PDF, text and voice note sent to the bot each become
reviewable records; approving from the card is recorded exactly like the
dashboard; redelivery creates nothing new; unpaired senders are ignored.

**Status:** built and tested against a fake Telegram (28 API integration
tests, 10 worker tests, safety rules mutation-checked); not yet run against
the real bot, which needs the user's BotFather token. Differences from the
list above: long polling instead of a webhook; the "I heard: ..." voice
echo moves to M7 with the assistant; captions are read as a note on the file's first page.
See `docs/telegram.md`.

### Milestone 7 --- Telegram assistant and living to-do list

-   Intent schema + intent model; routing precedence (commands, forwards,
    buttons, then the model); clarification buttons.
-   Templated answers: today, this week, due soon, waiting for review.
-   Task state on records (done/snooze/dismiss/undo) in chat and dashboard.
-   Tasks created in chat → draft → confirm card.
-   Reminders scheduler, daily digest, quiet hours, preferences UI.
-   Intent evaluation set and regression tests; prompt-injection tests
    (forwarded "approve everything" never approves anything).

**Exit:** the student can run their week from Telegram: ask what is
due, mark things done, get reminders, and approve new notices with
buttons, while every approval is still explicit and logged.

### Milestone 8 --- Email

-   Cloudflare Email Worker → `POST /webhooks/email` with HMAC.
-   Routing token + sender allowlist.
-   `PARSE_EMAIL` job with `mailparser`; reuse the common pipeline.
-   Gmail forwarding-confirmation handling.
-   Review Gmail OAuth scope requirements; add Gmail API polling only
    after the forwarding flow works.

**Exit:** a forwarded course/internship email becomes reviewable
records.

### Milestone 9 --- Product intelligence

-   Student profile and subject association.
-   Course tracking.
-   Opportunity tracking.
-   Timetable change detection with `record_revisions` and Calendar
    patch approval.
-   Cross-source deduplication.
-   Search/filter.
-   Evaluation expansion to 100--150 examples and holdout regression
    suite.

**Exit:** a changed timetable produces a field-level diff that, once
approved, patches the existing Calendar event; the app organises
ongoing academic information, not merely isolated uploads.

### Milestone 10 --- Reliability and polish

-   Failure recovery and queue monitoring.
-   Data retention/deletion.
-   Backup/restore test.
-   Secret and encryption-key rotation procedure.
-   Rate limits and usage dashboard.
-   Security review against `docs/threat-model.md`.
-   Responsive/accessibility pass.
-   Documentation and demo data.

**Exit:** repeatable local setup and reliable end-to-end demonstration.

------------------------------------------------------------------------

## 19. Local development and optional deployment

### Local first

Run React, Node (API + queue worker), the Python worker and Supabase
locally (Supabase CLI) or use hosted Supabase. Expose only the Node
webhook routes through an HTTPS tunnel for Meta/Cloudflare webhook
testing. Do not expose the Python worker or internal endpoints
publicly.

### Optional hosting

  Component               Hosting option
  ----------------------- ----------------------------------
  Frontend                Vercel
  Node API + worker       Google Cloud Run (min instances 1
                          for the worker, or a separate job)
  Python worker           Google Cloud Run (private)
  DB/Auth/Storage/Queue   Supabase
  Inbound email           Cloudflare Email Routing + Worker
  WhatsApp                Meta Cloud API

Keep the Python worker private. Queue consumers need a continuously
running process; on Cloud Run use minimum instances or a scheduled job.
The browser must never call the AI worker directly.

### Node `.env.example`

``` dotenv
NODE_ENV=development
PORT=4000
WEB_ORIGIN=http://localhost:5173

SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=      # Storage operations only
DATABASE_URL=                   # direct Postgres connection for Kysely/PGMQ
ALLOWED_USER_ID=

WHATSAPP_WEBHOOK_ENABLED=false
WHATSAPP_VERIFY_TOKEN=
WHATSAPP_APP_SECRET=
WHATSAPP_ACCESS_TOKEN=
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_BUSINESS_ACCOUNT_ID=
META_GRAPH_API_VERSION=

INBOUND_EMAIL_ENABLED=false
INBOUND_EMAIL_HMAC_SECRET=

GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=
TOKEN_ENCRYPTION_KEY=           # 32 bytes, base64

AI_SERVICE_URL=http://localhost:8000   # health/admin only
AI_SERVICE_AUTH_TOKEN=

TELEGRAM_BOT_ENABLED=false
TELEGRAM_BOT_TOKEN=
TELEGRAM_MAX_VOICE_SECONDS=300
```

### Python `.env.example`

``` dotenv
APP_ENV=development
PORT=8000

WORKER_DATABASE_URL=            # ai_worker role; NOT the service-role key
NODE_INTERNAL_URL=http://localhost:4000
AI_SERVICE_AUTH_TOKEN=

CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=

NVIDIA_API_KEY=
GEMINI_API_KEY=
ANTHROPIC_API_KEY=              # optional reference model

ENABLED_PROVIDERS=cloudflare
DEFAULT_TIMEZONE=Asia/Kolkata
DATE_ORDER=DMY
MAX_FILE_SIZE_MB=20
MAX_PDF_PAGES=50
```

Configure only active providers. Never commit secrets.

------------------------------------------------------------------------

## 20. Cost controls

The aim is low-cost development, not an assumption that every service
remains free.

Initial choices:

-   Supabase Free for early development.
-   Local Node/Python services.
-   Cloudflare Workers AI free allocation for initial vision tests.
-   Cloudflare Email Routing (free) for inbound email.
-   NVIDIA/Gemini/paid reference models only for public/synthetic
    benchmarks until terms are reviewed.
-   Google Calendar API within published quotas.
-   Meta test assets for WhatsApp development (the account is now
    disabled; §8).
-   Telegram Bot API (free). Voice transcription and the intent model
    use Cloudflare Neurons from the same daily budget as extraction;
    intent calls are small text calls, but voice notes and chat volume
    must be measured before relying on the free allocation.
-   No paid BSP, Redis, vector database, GPU server or paid OCR
    subscription until local OCR is benchmarked.

**Supabase Free projects are paused after a period of inactivity**
(currently about one week). A paused project silently breaks webhook and
email ingestion. Once WhatsApp or email intake is live, either keep the
project active (for example a scheduled health query) or move to a paid
plan. Re-check the current policy.

Monitor:

-   Supabase database/storage/egress and pause status;
-   Cloudflare Neurons;
-   model API quotas;
-   Cloud Run CPU/memory/requests if hosted;
-   domain renewal;
-   SIM/number maintenance if a dedicated number is required;
-   Google verification/security assessment if public restricted-scope
    Gmail access is later pursued;
-   file storage, backups and logs;
-   WhatsApp outbound message charges if outbound features are ever
    enabled.

Do not give a fixed monthly total until actual document volume and model
consumption are measured.

Safeguards: maximum file size; maximum PDF pages; maximum AI calls per
source; per-day inference budget; timeouts; maximum retries; manual
retry; duplicate request suppression; usage dashboard.

------------------------------------------------------------------------

## 21. Acceptance criteria

### Functional

-   [ ] User can authenticate; public sign-up is disabled.
-   [ ] Manual upload works end to end.
-   [ ] One timetable can generate multiple exam records.
-   [ ] Multi-branch timetables pre-select only the student's rows.
-   [ ] Assignment notice produces task records.
-   [ ] Date-only values remain dates and become all-day events.
-   [ ] Ambiguous day/month, missing year and relative dates are
    flagged.
-   [ ] Original source remains linked to records with field-level
    evidence.
-   [ ] User can edit and approve records.
-   [ ] Calendar events are created only after approval, in the
    NoticeFlow calendar.
-   [ ] Approved changes patch mapped events; Google-side edits produce
    a conflict, not an overwrite.
-   [ ] Failed processing can be retried manually.
-   [x] WhatsApp adapter built and tested against a fake Meta (live use
    blocked: Meta disabled the account).
-   [ ] Duplicate webhook delivery does not duplicate sources.
-   [ ] Telegram: text, photo, PDF and voice note become reviewable
    records.
-   [ ] Telegram: records can be approved and added to Calendar with
    separate buttons, recorded like dashboard approvals.
-   [ ] Telegram: questions are answered only from the user's records;
    done/snooze/undo work in chat and show in the dashboard.
-   [ ] Telegram: reminders and the daily digest arrive on time and
    respect quiet hours; no duplicates.
-   [ ] Email forwarding works.

### Safety and reliability

-   [ ] RLS denies `anon` and cross-user access.
-   [ ] Python worker cannot read or write records, approvals, Calendar
    links or tokens.
-   [ ] API keys/OAuth tokens are not exposed to browser; refresh tokens
    are encrypted at rest.
-   [ ] Webhook signatures and email HMACs are validated.
-   [ ] Messages from unknown senders are quarantined and their media is
    not downloaded.
-   [ ] File type/size are validated.
-   [ ] Prompt injection cannot trigger external actions.
-   [ ] Forwarded Telegram content is never interpreted as a command.
-   [ ] Free-text chat cannot approve records or Calendar actions
    without a button press.
-   [ ] The bot only ever messages the paired chat.
-   [ ] Calendar action cannot bypass approval.
-   [ ] Calendar retries are idempotent (deterministic event IDs).
-   [ ] Source insert and job enqueue are atomic.
-   [ ] Provider quota exhaustion does not silently lose data.

### Evaluation

-   [ ] 20--30 example golden set by Milestone 2; 100--150 by
    Milestone 9.
-   [ ] Telegram intent set (50+ messages) by Milestone 7.
-   [ ] Fixed holdout set.
-   [ ] Classification/date/table/branch metrics.
-   [ ] Provider latency and quota tracking.
-   [ ] Model/prompt version recorded per extraction.
-   [ ] Regression tests after extraction changes.

------------------------------------------------------------------------

## 22. Official documentation and references

These are primary documentation/policy sources. Re-check them during
implementation because API versions, terms, model availability and
pricing change.

### Meta / WhatsApp

1.  [WhatsApp Business Platform
    overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview)
    --- Cloud API, messaging and webhooks.
2.  [Cloud API vs. On-Premises
    API](https://developers.facebook.com/docs/whatsapp/cloud-vs-onprem)
    --- Meta-hosted Cloud API.
3.  [Meta Graph API
    Webhooks](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/)
    --- webhook setup, verification and signatures.
4.  [WhatsApp Business Platform
    Terms](https://www.whatsapp.com/legal/WhatsApp-Terms-for-WhatsApp-Business-Platform)
    --- current business-purpose and AI Provider clauses; check
    effective date and section numbering.
5.  [WhatsApp Business Messaging
    Policy](https://business.whatsapp.com/policy) --- messaging and
    user-data policy.
6.  [Meta System
    Users](https://developers.facebook.com/docs/marketing-api/system-users/)
    --- long-lived access tokens.

### Telegram

-   [Telegram Bot API](https://core.telegram.org/bots/api) --- `getUpdates`
    long polling, `getFile` (20 MB limit), messages,
    inline keyboards and callback queries.
-   [Bots: features](https://core.telegram.org/bots/features) and
    [Bots FAQ, including rate limits](https://core.telegram.org/bots/faq).
-   [Telegram Bot Platform Developer Terms](https://telegram.org/tos/bot-developers).
-   [Cloudflare Workers AI: Whisper large v3 turbo](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/).

### Supabase

7.  [Supabase Queues](https://supabase.com/docs/guides/queues) ---
    durable Postgres-native queues.
8.  [PGMQ documentation](https://supabase.com/docs/guides/queues/pgmq)
    --- `send`, `read`, `set_vt`, `archive`, `read_ct`.
9.  [Supabase pricing](https://supabase.com/pricing) --- current quotas,
    billing and free-project pausing.
10. [Supabase Row Level
    Security](https://supabase.com/docs/guides/database/postgres/row-level-security)
    --- access policies.
11. [Supabase JWT signing
    keys](https://supabase.com/docs/guides/auth/signing-keys) --- JWKS
    verification.
12. [Supabase Postgres
    roles](https://supabase.com/docs/guides/database/postgres/roles) ---
    creating the `ai_worker` role.

### Cloudflare / AI

13. [Workers AI
    pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
    --- free allocation and paid usage.
14. [Llama 3.2 11B
    Vision](https://developers.cloudflare.com/workers-ai/models/llama-3.2-11b-vision-instruct/)
    --- vision capability and model-level retention designation.
15. [Workers AI data
    usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/)
    --- content, retention, training and exceptions.
16. [Cloudflare Email
    Workers](https://developers.cloudflare.com/email-routing/email-workers/)
    --- inbound email processing.

### Google

17. [Google Calendar API
    overview](https://developers.google.com/workspace/calendar/api/guides/overview).
18. [Calendar events
    insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)
    --- client-supplied event `id` rules.
19. [Calendar events
    patch](https://developers.google.com/workspace/calendar/api/v3/reference/events/patch).
20. [Calendar API
    scopes](https://developers.google.com/workspace/calendar/api/auth).
21. [OAuth refresh token
    expiration](https://developers.google.com/identity/protocols/oauth2#expiration)
    --- 7-day expiry in Testing status.
22. [Gmail API
    guides](https://developers.google.com/workspace/gmail/api/guides).
23. [Restricted scope
    verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification).
24. [Gmail push
    notifications](https://developers.google.com/workspace/gmail/api/guides/push).

### Infrastructure and libraries

25. [FastAPI Background
    Tasks](https://fastapi.tiangolo.com/tutorial/background-tasks/).
26. [Google Cloud Run pricing](https://cloud.google.com/run/pricing).
27. [PyMuPDF](https://pymupdf.readthedocs.io/).
28. [PaddleOCR](https://www.paddleocr.ai/).
29. [Pydantic](https://docs.pydantic.dev/).
30. [datamodel-code-generator](https://koxudaxi.github.io/datamodel-code-generator/).
31. [Express](https://expressjs.com/).
32. [Kysely](https://kysely.dev/).
33. [Ajv](https://ajv.js.org/).

------------------------------------------------------------------------

## 23. Immediate next actions

1.  Create the Supabase project, disable sign-ups and create the user;
    create the Google Cloud project with the consent screen in
    production; create the Cloudflare account.
2.  Create the monorepo (pnpm + uv) and scaffold React, Node/Express and
    the Python worker.
3.  Write the JSON Schemas and code generation.
4.  Write migrations: v1.1 tables, enums, constraints, RLS, `ai_worker`
    role, private bucket and PGMQ queues.
5.  Implement Node auth middleware, Kysely, queue helpers and the manual
    upload endpoint (store + source + enqueue in one transaction).
6.  Implement the Python worker loop and the signed-URL fetch; prove the
    Node → Python → Node round trip with a stub extractor.
7.  Build the golden set (20--30 synthetic timetables/notices) and the
    scoring script.
8.  Implement PDF/image processing, provider adapters, date resolution
    and the branch filter; pick the default provider from scores.
9.  Build the review interface.
10. Implement Calendar with deterministic event IDs after the approval
    workflow works.
11. Add the WhatsApp adapter, then the email adapter.

**Status (v1.2):** steps 1--10 are done and the WhatsApp adapter is
built but disabled (§8). Next: the Telegram bot (M6, M7), then email
(M8).

**First demonstrable milestone (M4):** upload a timetable image, see it
appear in NoticeFlow, extract the examination rows for the student's
branch, correct them in the dashboard, approve them and create the
corresponding events in the NoticeFlow Google calendar.

**Second demonstration (M6):** forward the same timetable to the
Telegram bot, approve the rows from the reply card, and add them to
Google Calendar with the separate button.

**Third demonstration (M7):** ask the bot "what's due this week?",
mark an item done, and receive the next morning's digest.
