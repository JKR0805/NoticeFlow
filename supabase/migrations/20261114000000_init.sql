-- NoticeFlow v1.1 initial schema (plan §4, §7, §16).
-- Node connects with a privileged role and scopes every query by user_id.
-- RLS is enabled everywhere as defence in depth: no policies for anon,
-- owner-only policies for authenticated, none at all for secret tables.

create extension if not exists pgmq;

-- ---------------------------------------------------------------- enums
create type source_type     as enum ('upload','whatsapp','email_forward','gmail','manual','url');
create type source_status   as enum ('received','fetching','queued','processing','extracted','quarantined','unsupported','failed');
create type job_status      as enum ('queued','running','succeeded','waiting_quota','failed');
create type record_type     as enum ('exam','class','assignment','task','opportunity','course','announcement','deadline');
create type record_status   as enum ('draft','approved','rejected','superseded');
create type revision_status as enum ('proposed','applied','dismissed');
create type sync_status     as enum ('pending','synced','failed','conflict');

create function set_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

-- ---------------------------------------------------------------- tables
create table profiles (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  institution text,
  department  text,
  branch      text,
  section     text,
  year        int,
  semester    int,
  electives   text[] not null default '{}',
  subjects    text[] not null default '{}',
  timezone    text not null default 'Asia/Kolkata',
  date_order  text not null default 'DMY' check (date_order in ('DMY','MDY')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table integrations (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users(id) on delete cascade,
  kind             text not null check (kind in ('whatsapp','email','google_calendar','gmail')),
  enabled          boolean not null default false,
  sender_allowlist text[] not null default '{}',  -- wa_ids / email addresses allowed to submit
  routing_token    text,                           -- email forwarding routing token
  config           jsonb not null default '{}',    -- non-secret metadata only
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (user_id, kind)
);

create table oauth_tokens (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  provider          text not null,
  refresh_token_enc bytea not null,   -- AES-256-GCM: iv || ciphertext || tag
  key_version       int not null default 1,
  scopes            text[] not null default '{}',
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (user_id, provider)
);

create table source_items (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade,
  source_type         source_type not null,
  external_message_id text,
  sender              text,
  subject             text,
  received_at         timestamptz not null default now(),
  original_sent_at    timestamptz,          -- often unknown for forwarded content
  body_text           text,
  content_hash        text,
  status              source_status not null default 'received',
  status_detail       text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index source_items_external_uq
  on source_items (user_id, source_type, external_message_id) where external_message_id is not null;
create index source_items_user_created_idx on source_items (user_id, created_at desc);

create table inbound_events (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  source_id   uuid references source_items(id) on delete set null,
  channel     text not null,
  external_id text not null,
  payload     jsonb not null default '{}',
  received_at timestamptz not null default now(),
  unique (channel, external_id)
);

create table attachments (
  id                uuid primary key default gen_random_uuid(),
  source_id         uuid not null references source_items(id) on delete cascade,
  user_id           uuid not null references auth.users(id) on delete cascade,
  storage_path      text not null,
  original_filename text,
  mime_type         text not null,
  detected_type     text,
  file_size         bigint not null,
  sha256            text not null,
  page_count        int,
  processing_status text not null default 'pending',
  created_at        timestamptz not null default now()
);
create index attachments_source_idx on attachments (source_id);
create index attachments_user_sha_idx on attachments (user_id, sha256);

create table processing_jobs (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  source_id    uuid not null references source_items(id) on delete cascade,
  job_type     text not null,
  status       job_status not null default 'queued',
  attempts     int not null default 0,
  max_attempts int not null default 3,
  last_error   text,
  queue_msg_id bigint,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create index processing_jobs_source_idx on processing_jobs (source_id);

create table extraction_runs (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  source_id      uuid not null references source_items(id) on delete cascade,
  job_id         uuid references processing_jobs(id) on delete set null,
  provider       text not null,
  model          text,
  prompt_version text,
  schema_version text not null,
  raw_output     jsonb,
  metrics        jsonb not null default '{}',
  status         text not null,
  error          text,
  created_at     timestamptz not null default now()
);

create table notice_records (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  source_id         uuid not null references source_items(id) on delete cascade,
  extraction_run_id uuid references extraction_runs(id) on delete set null,
  record_type       record_type not null,
  title             text not null,
  description       text,
  subject_or_course text,
  organizer         text,
  applies_to        jsonb not null default '{}',
  start_at          timestamptz,
  start_date        date,
  end_at            timestamptz,
  end_date          date,
  due_at            timestamptz,
  due_date          date,
  is_all_day        boolean not null default false,
  timezone          text not null default 'Asia/Kolkata',
  raw_date_text     text,
  location          text,
  url               text,
  eligibility       text,
  instructions      jsonb not null default '[]',
  preselected       boolean not null default false,
  warnings          jsonb not null default '[]',
  status            record_status not null default 'draft',
  version           int not null default 1,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  -- at most one of *_at / *_date per value; never invent a time for a date
  constraint start_one_form check (start_at is null or start_date is null),
  constraint end_one_form   check (end_at   is null or end_date   is null),
  constraint due_one_form   check (due_at   is null or due_date   is null),
  constraint all_day_dates_only check (not is_all_day or (start_at is null and end_at is null and due_at is null)),
  constraint end_after_start check (
    (start_at   is null or end_at   is null or end_at   >= start_at) and
    (start_date is null or end_date is null or end_date >= start_date)
  )
);
create index notice_records_user_status_idx on notice_records (user_id, status);
create index notice_records_source_idx on notice_records (source_id);

create table notice_evidence (
  id            uuid primary key default gen_random_uuid(),
  record_id     uuid not null references notice_records(id) on delete cascade,
  user_id       uuid not null references auth.users(id) on delete cascade,
  field_name    text not null,
  attachment_id uuid references attachments(id) on delete set null,
  page          int,
  table_row     int,
  table_col     int,
  bbox          jsonb,
  quoted_text   text,
  email_header  text
);
create index notice_evidence_record_idx on notice_evidence (record_id);

create table record_revisions (
  id           uuid primary key default gen_random_uuid(),
  record_id    uuid not null references notice_records(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  source_id    uuid references source_items(id) on delete set null,
  from_version int not null,
  to_version   int not null,
  diff         jsonb not null,  -- {field: {old, new}}
  status       revision_status not null default 'proposed',
  created_at   timestamptz not null default now(),
  decided_at   timestamptz
);

create table approvals (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  record_id   uuid not null references notice_records(id) on delete cascade,
  revision_id uuid references record_revisions(id) on delete set null,
  action      text not null check (action in (
    'approve_record','reject_record','approve_calendar_create',
    'approve_calendar_update','approve_calendar_delete')),
  note        text,
  decided_at  timestamptz not null default now()
);

create table calendar_links (
  id                  uuid primary key default gen_random_uuid(),
  record_id           uuid not null unique references notice_records(id) on delete cascade,
  user_id             uuid not null references auth.users(id) on delete cascade,
  google_calendar_id  text not null,
  google_event_id     text not null,   -- deterministic, derived from record id
  etag                text,
  last_synced_version int,
  sync_status         sync_status not null default 'pending',
  last_error          text,
  idempotency_key     text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table action_logs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  action      text not null,
  target_type text,
  target_id   uuid,
  status      text not null,
  request     jsonb,
  response    jsonb,
  created_at  timestamptz not null default now()
);

create table model_usage (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  run_id       uuid references extraction_runs(id) on delete set null,
  provider     text not null,
  model        text,
  requests     int not null default 1,
  tokens_in    int,
  tokens_out   int,
  neurons      numeric,
  pages        int,
  latency_ms   int,
  error_type   text,
  est_cost_usd numeric,
  created_at   timestamptz not null default now()
);

-- updated_at triggers
do $$
declare t text;
begin
  foreach t in array array['profiles','integrations','oauth_tokens','source_items','processing_jobs','notice_records','calendar_links']
  loop
    execute format('create trigger %I_updated_at before update on %I for each row execute function set_updated_at()', t, t);
  end loop;
end $$;

-- ---------------------------------------------------------------- RLS
do $$
declare t text;
begin
  foreach t in array array[
    'profiles','integrations','oauth_tokens','source_items','inbound_events','attachments','processing_jobs',
    'extraction_runs','notice_records','notice_evidence','record_revisions','approvals','calendar_links',
    'action_logs','model_usage']
  loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;

-- Owner-only read/write for authenticated on non-secret tables. anon gets nothing.
-- integrations / oauth_tokens: deliberately NO policy (deny all) -- Node only.
do $$
declare t text;
begin
  foreach t in array array[
    'source_items','inbound_events','attachments','processing_jobs','extraction_runs','notice_records',
    'notice_evidence','record_revisions','approvals','calendar_links','action_logs','model_usage']
  loop
    execute format('create policy owner_all on %I for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
  end loop;
end $$;
create policy owner_all on profiles for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------------------------------------------------------------- queues
select pgmq.create('ingest');
select pgmq.create('process_source');
select pgmq.create('extraction_results');
select pgmq.create('calendar_actions');

-- ---------------------------------------------------------------- ai_worker role
-- Least privilege for the Python worker. The login password is NOT set here:
--   alter role ai_worker login password '...';   (run once, out of band)
do $$
begin
  if not exists (select from pg_roles where rolname = 'ai_worker') then
    create role ai_worker nologin;
  end if;
end $$;

grant usage on schema public to ai_worker;
grant select on source_items, attachments to ai_worker;
grant select, insert on extraction_runs to ai_worker;
grant insert on model_usage to ai_worker;
grant select on processing_jobs to ai_worker;
grant update (status, attempts, last_error, updated_at) on processing_jobs to ai_worker;

-- Queue access: consume process_source, publish extraction_results. Nothing else.
grant usage on schema pgmq to ai_worker;
grant execute on all functions in schema pgmq to ai_worker;
grant select on pgmq.meta to ai_worker;
grant select, update, delete on pgmq.q_process_source to ai_worker;
grant insert on pgmq.a_process_source to ai_worker;
grant insert on pgmq.q_extraction_results to ai_worker;
grant usage on all sequences in schema pgmq to ai_worker;

-- RLS is enabled on these tables, so the grants above are not enough: add explicit
-- worker policies (non-bypass roles see zero rows without one).
create policy worker_select on source_items    for select to ai_worker using (true);
create policy worker_select on attachments     for select to ai_worker using (true);
create policy worker_select on processing_jobs for select to ai_worker using (true);
create policy worker_update on processing_jobs for update to ai_worker using (true) with check (true);
create policy worker_select on extraction_runs for select to ai_worker using (true);
create policy worker_insert on extraction_runs for insert to ai_worker with check (true);
create policy worker_insert on model_usage     for insert to ai_worker with check (true);

-- Keep the worker out of everything it should never see.
revoke all on notice_records, notice_evidence, record_revisions, approvals, calendar_links,
  oauth_tokens, integrations, profiles, inbound_events, action_logs from ai_worker;
