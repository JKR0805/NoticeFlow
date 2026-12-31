# Monitoring and recovery

## Endpoints

| Endpoint | Access | Meaning |
|---|---|---|
| `GET /health` | public | The API process answers. Does not touch the database, so a database outage never causes a restart loop |
| `GET /ready` | public | 200 only when Postgres answers, every required queue exists and the worker's heartbeat is under 60 s old; otherwise 503 with the state of each |
| `GET /api/ops/status` | signed in | Queue depths, oldest waiting message, worker heartbeat, today's Neurons against the budget |

The strip under the app's navigation shows the last one; open it for the queue table. *In flight* means a message has been
picked up and is hidden: it is being processed or is waiting out a retry delay (PGMQ does not tell these apart). *Archived*
counts everything ever dead-lettered and does not go down after a successful retry.

## Uptime check

`.github/workflows/uptime.yml` calls `/health` twice an hour once the repository variable `DEMO_URL` is set, and GitHub e-mails
you when it fails. Scheduled runs can be late, and GitHub switches them off after 60 days without a commit.

For checks every five minutes, use [UptimeRobot](https://uptimerobot.com): *New monitor → HTTP(s)*, URL
`<demo URL>/health`, interval 5 minutes. Free hosting sleeps when idle, so the first check may be slow. Monitor `/health`, not `/ready`,
unless you want an alert whenever the worker is off.

**Status:** neither is active yet, because the demo has no public URL.

## Logs

The API and the worker write one JSON object per line with the same fields:

| Field | Meaning |
|---|---|
| `request_id` | Set per HTTP request, returned as `X-Request-Id`, and carried through the queues to the worker and back |
| `job_id`, `notice_id` | The job and the notice |
| `stage` | `upload`, `download`, `ocr`, `vision`, `text_model`, `extraction`, `result`, `calendar`, ... |
| `duration_ms`, `outcome`, `attempt`, `error_code` | What happened |

Document text, message bodies, tokens and signed links are never logged. To follow one notice, filter both logs by
`notice_id`; `node scripts/latency.mjs --notice <id> api.log worker.log` prints its timings as a table.

## Failed jobs

A job is tried 3 times (extraction) or 5 times (downloads, calendar) with growing delays. After the last failure, or at once
for an error that cannot heal, its message moves to the queue's archive table and a row in `job_failures` records why. The
notice then appears under **Failed / Needs Retry**.

- **Retry** puts the job back on its queue. The state change, an audit entry and the new message commit together, and only
  a failed job is accepted, so pressing twice cannot run it twice (the second request gets 409).
- **A calendar retry cannot create a second event.** The event id is derived from the record. If the first attempt reached
  Google and only the reply was lost, the retry finds that event and adopts it.

```sql
-- why jobs failed in the last week
select error_code, count(*), max(created_at) from job_failures where created_at > now() - interval '7 days' group by 1 order by 2 desc;
```

## Stopping and deploying

On SIGTERM or SIGINT both services stop taking work and finish what they hold: the API within 20 seconds, while the worker
interrupts a long model call and returns the job to the queue without using up an attempt.

**Upgrade order for migration `20261231000000_job_lifecycle.sql`:** database, worker, API, and last the web app. Merging to
`main` publishes the web app on Vercel at once, so do the other three before you merge. The new worker needs the new columns, and the old worker rejects the `request_id` that the new API adds to its messages. The
new web app calls API routes that the old API does not have.
