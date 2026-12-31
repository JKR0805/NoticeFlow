-- Job lifecycle, dead-letter visibility and worker heartbeat (operations update).
-- Additive only: the previous API and worker keep running against this schema.

-- ---------------------------------------------------------------- jobs
-- Calendar syncs now have a job row too (record_id set). `payload` is the queue message body: permanent failures
-- remove the message, and a manual retry needs it to enqueue the same work again. IDs only, never file bytes.
alter table processing_jobs
  add column if not exists record_id       uuid references notice_records(id) on delete cascade,
  add column if not exists payload         jsonb,
  add column if not exists last_error_code text,
  add column if not exists next_retry_at   timestamptz,
  add column if not exists request_id      text,
  add column if not exists manual_retries  int not null default 0;
create index if not exists processing_jobs_user_status_idx on processing_jobs (user_id, status);
create index if not exists processing_jobs_record_idx on processing_jobs (record_id) where record_id is not null;

-- The job that currently owns a calendar link. Older failed jobs of the same record cannot be retried.
alter table calendar_links
  add column if not exists current_job_id uuid references processing_jobs(id) on delete set null;

-- ---------------------------------------------------------------- failure history
-- One row each time a job stops for good. It survives a later successful retry, and it is what makes a message in
-- a PGMQ archive table findable from the notice or record it belongs to.
create table if not exists job_failures (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  job_id        uuid not null references processing_jobs(id) on delete cascade,
  source_id     uuid not null references source_items(id) on delete cascade,
  record_id     uuid references notice_records(id) on delete cascade,
  job_type      text not null,
  queue         text not null,
  queue_msg_id  bigint,
  attempts      int not null,
  error_code    text not null,
  error_message text not null,
  request_id    text,
  created_at    timestamptz not null default now()
);
create index if not exists job_failures_job_idx on job_failures (job_id, created_at desc);
create index if not exists job_failures_user_idx on job_failures (user_id, created_at desc);
alter table job_failures enable row level security;
drop policy if exists owner_select on job_failures;
create policy owner_select on job_failures for select to authenticated using (user_id = auth.uid());

-- ---------------------------------------------------------------- worker heartbeat
create table if not exists worker_heartbeats (
  worker_id     text primary key,
  provider      text not null,
  daily_budget  numeric,          -- the worker's own Neuron budget: the API has no other way to know it
  version       text,
  current_job_id uuid,
  started_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now()
);
alter table worker_heartbeats enable row level security; -- no policy for authenticated: only the API (and the worker) read it
drop policy if exists worker_all on worker_heartbeats;
create policy worker_all on worker_heartbeats for all to ai_worker using (true) with check (true);
grant select, insert, update, delete on worker_heartbeats to ai_worker;

-- ---------------------------------------------------------------- ai_worker
-- Column-level, as before: the worker reports progress on a job but cannot re-own or re-point it.
grant update (max_attempts, last_error_code, next_retry_at) on processing_jobs to ai_worker;
revoke all on job_failures from ai_worker;
