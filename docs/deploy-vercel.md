# Deploying the frontend to Vercel

Vercel hosts **only the website** (`apps/web`). NoticeFlow also needs a hosted **API**, **worker** and
**Supabase project**; those are not on Vercel. See "What else must be hosted" at the end.

## 1. Before you deploy

1. Make sure `apps/web/public/privacy.html` and `terms.html` have your name and contact email (no
   `REPLACE_WITH_*` placeholders left). The production build refuses to run otherwise.
2. Commit and push the repository to GitHub/GitLab/Bitbucket (`.env` is git-ignored: keep it that way).

## 2. Create the Vercel project

1. Vercel → **Add New → Project** → import the repository.
2. **Root Directory:** `apps/web`. Turn on **"Include source files outside of the Root Directory"**
   (the project is a pnpm workspace and needs the root lockfile).
3. Framework preset: **Vite** (detected). The rest comes from `apps/web/vercel.json`:
   install `pnpm install --frozen-lockfile`, build `pnpm build`, output `dist`.
4. **Environment variables** (Production and Preview):

   | Name | Value |
   |---|---|
   | `VITE_SUPABASE_URL` | your hosted Supabase project URL |
   | `VITE_SUPABASE_ANON_KEY` | its **anon/publishable** key (never the service-role key) |
   | `VITE_API_URL` | the public HTTPS URL of your NoticeFlow API |

   Anything starting with `VITE_` is baked into the public JavaScript. Only put public values here.
5. Deploy. Then add your domain under **Settings → Domains**.

## 3. What `vercel.json` already does

- Clean URLs: `/privacy` and `/terms` serve the static pages.
- Security headers: Content-Security-Policy (scripts only from your own origin; no inline scripts),
  `X-Frame-Options: DENY`, `nosniff`, a strict referrer policy and a locked-down permissions policy.
- Long-lived caching for the hashed files in `/assets`.
- `/` also contains real content in `index.html` (not just an empty shell), so crawlers and Google's reviewers
  see a description of the app and the policy links without running JavaScript.

## 4. Settings to update once you have the URLs

| Where | Change |
|---|---|
| **API `.env`** | `WEB_ORIGIN=https://YOUR-DOMAIN,http://localhost:5173` (comma-separated; the first is where Google returns you, all are allowed to call the API) |
| **API `.env`** | `GOOGLE_REDIRECT_URI=https://api.YOUR-DOMAIN/oauth/google/callback` |
| **Google Cloud → Credentials** | add that exact URI under *Authorized redirect URIs* |
| **Supabase → Authentication → URL configuration** | Site URL `https://YOUR-DOMAIN`; add it to redirect URLs |
| **Supabase → Authentication → Providers/Settings** | keep **sign-ups disabled** (the app is single-user) |

## 5. Check it

- Open `https://YOUR-DOMAIN/`: the landing page, with Privacy and Terms links in the footer.
- Open `/privacy` and `/terms`: no placeholder text.
- Sign in, upload a notice, review it.
- Browser dev tools → Console: no Content-Security-Policy errors. If one appears for an origin you use
  (for example a different Supabase or API host), tell me the message and I will adjust the policy.

## What else must be hosted

Vercel cannot run these, and the site does not work without them:

1. **Supabase (hosted project):** see "Setting up the hosted Supabase project" below.
2. **The API** (`services/api`): a long-running Node process (it also runs queue consumers), reachable over HTTPS.
3. **The worker** (`services/ai-service`): a long-running Python process. It must be able to reach the API's
   `/internal` endpoints and the database, but should **not** be exposed to the internet.
4. Production values for every secret in `.env.example` (never commit them).

Running the API only on your own computer while the site is on Vercel will not work reliably: other devices
cannot reach it, and browsers restrict a public HTTPS page calling a local address.

## Setting up the hosted Supabase project

1. Create a project at supabase.com. Note the project URL, the **anon/publishable** key and the
   **service-role** key (Project Settings → API keys), and the database password.
2. **Connection string:** dashboard → **Connect** → **Session pooler**. It looks like
   `postgresql://postgres.<project-ref>:<password>@<region>.pooler.supabase.com:5432/postgres`. Replace the
   whole `[YOUR-PASSWORD]` placeholder, brackets included. This is `DATABASE_URL`.
3. **Apply the migrations** in filename order. With the local Docker stack running you can use its `psql`
   instead of installing one:

   ```sh
   for f in supabase/migrations/*.sql; do
     docker exec -i supabase_db_NoticeFlow psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q < "$f" || break
   done
   ```

   (`npx supabase link` + `npx supabase db push` also works if you prefer the CLI.)
   When updating an existing project, apply only the files that are new, before restarting the worker and then the API
   ([why this order](monitoring.md)).
4. **Worker role password:** `alter role ai_worker login password '<random>';` then
   `WORKER_DATABASE_URL=postgresql://ai_worker.<project-ref>:<random>@<pooler-host>:5432/postgres`.
5. **Storage:** create a **private** bucket named `sources` (20 MB limit; PDF, PNG, JPEG, WEBP).
6. **Authentication → Sign In / Providers:** turn **off** "Allow new users to sign up".
7. **Authentication → Users → Add user** (auto-confirm), then put that user's UUID in `ALLOWED_USER_ID`.
8. Put the URL and service-role key in the API's `.env`, and the URL and anon key in Vercel.

Integration tests never use this database: they read `TEST_DATABASE_URL` and refuse anything but a local host.
