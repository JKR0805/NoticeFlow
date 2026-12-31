# The public demo

The demo shows the review flow to anyone with the link, without an account and without touching the private instance. It
is the same code started with `DEMO_MODE=true`, in its own container with its own database.

**Status:** built and tested locally in Docker. Not deployed yet; there is no public URL until the steps below are done.

## What is real and what is simulated

| Part | In the demo |
|---|---|
| Queues, retries, dead-lettering, manual retry | Real: the same Postgres, PGMQ and Node code |
| Review, record approval, calendar approval | Real |
| Calendar sync, idempotency, conflict detection | Real sync code against an in-memory calendar |
| Grounded quotes, date resolution, date warnings | Real output of the worker's code, computed in advance |
| The AI model's answers | Written by hand for the bundled synthetic notices |
| The Python worker | Replaced by a small Node stand-in that uses the same queues |
| Uploads, Google sign-in, Telegram, WhatsApp | Not available |

`services/api/demo/make_seed.py` builds the notices. It feeds each hand-written answer through the worker's own grounding
and date code, and a test fails when the committed `seed.json` no longer matches what that code produces.

## How visitors are kept apart

- The first visit creates a workspace: a throwaway user row (`demo-<id>@demo.invalid`), seven notices and a signed token.
- Every query is scoped by user, as in the private app, so one visitor never sees another's changes.
- Workspaces are deleted about two hours after they were created, and all of them on a restart.

## Safeguards

- The server refuses to start if any Google, Cloudflare, Telegram, WhatsApp or Supabase service credential is set, or if
  its database has ever had a real user. It never reads the repository's `.env`.
- Routes are listed one by one in `modules/demo/app.ts`; private routes, webhooks and `/internal` do not exist there.
- No uploads: visitors choose from bundled samples.
- Per-minute limits by address and by workspace, stricter ones for writes and samples, and a cap on open workspaces.

## Run it locally

It needs a database without real users, so not your normal local one. A second local stack works:

```sh
mkdir -p ../noticeflow-demo-db && cp -r supabase ../noticeflow-demo-db/
# in ../noticeflow-demo-db/supabase/config.toml change project_id, and change port 54322 to 55322 and 54320 to 55320
(cd ../noticeflow-demo-db && npx supabase@3.8.0 db start)

docker build -f deploy/demo.Dockerfile -t noticeflow-demo .
docker run --rm -p 4100:4000 -e DEMO_SESSIONS_PER_ADDRESS=1000 \
  -e DATABASE_URL=postgresql://postgres:postgres@host.docker.internal:55322/postgres noticeflow-demo
pnpm --filter @noticeflow/web test:e2e      # Playwright, against http://localhost:4100
```

## Deploy it (Render)

1. **Database.** Create a *second* Supabase project just for the demo. Copy its session pooler connection string.
2. **Service.** In Render choose *New → Blueprint* and select this repository; `render.yaml` describes the service. Enter the
   connection string as `DATABASE_URL`. The first deploy fails until the migrations are applied (next step does that).
3. **GitHub → Settings → Secrets and variables → Actions:**

   | Kind | Name | Value |
   |---|---|---|
   | Secret | `RENDER_DEPLOY_HOOK_URL` | Render → the service → Settings → Deploy Hook |
   | Secret | `DEMO_DATABASE_URL` | the demo database's connection string |
   | Variable | `DEMO_URL` | the service's public URL |

4. Push to `main`, or re-run the latest CI run there. After all checks pass, CI migrates the demo database, triggers the
   deploy and waits until `/health` reports that commit and `/ready` answers 200. If the settings are missing, the deploy
   job ends with a warning and deploys nothing.
5. **Check the proxy setting.** Rate limits need the visitor's own address. Open the demo from two networks (for
   example Wi-Fi and mobile data) and compare the `RateLimit` header of `POST /api/demo/session` in the browser's network
   tools: each network should count down on its own. If they share one count, raise `TRUST_PROXY_HOPS` by one. Do not set it higher than needed, or visitors can fake it.

`autoDeployTrigger` is `off` on purpose. With `checksPass`, Render would wait for every check on the commit, including the CI
job that is waiting for Render.

Keep it to one instance: tokens and the simulated calendar are held in memory.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `DEMO_MODE` | `false` | `true` starts the demo instead of the private app |
| `DATABASE_URL` | required | the demo's own database |
| `TRUST_PROXY_HOPS` | `0` | reverse proxies in front of the server |
| `DEMO_SESSION_TTL_MINUTES` | `120` | how long a workspace lives |
| `DEMO_MAX_SESSIONS` | `200` | open workspaces at one time |
| `DEMO_SESSIONS_PER_ADDRESS` | `20` | new workspaces per address in ten minutes |
| `DEMO_PROCESSING_MS` | `2500` | pretend extraction time |
