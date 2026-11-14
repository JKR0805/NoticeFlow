# Publishing the Google OAuth app

You are on the **Branding** (consent screen) page. This lists what to enter, and what you can skip.

## First, decide whether you need to fill these fields at all

The only thing you must do for NoticeFlow to keep working is set **Publishing status → In production**.
In "Testing" status Google expires refresh tokens after 7 days.

- **Is verification required?** That depends on how Google classifies the scope. Open
  **Data Access** (or "Scopes") in the console: it labels `calendar.app.created` as non-sensitive,
  sensitive or restricted. Non-sensitive scopes do not need verification. Sensitive or restricted ones do
  (home page, privacy policy, a domain you own, and a demo video).
- **If no verification is needed**, the home page, privacy and terms fields are optional. NoticeFlow's pages
  still exist (below) and are worth filling in once you have a domain.
- **Verification also expects a way to test the app.** NoticeFlow has no public sign-up, so you would give
  Google a demo video (and, if asked, a test account). Plan for that before you start.

## What to enter

You need a domain you own, for example `noticeflow.example.com`, with the frontend deployed on it
(see `docs/deploy-vercel.md`). Replace `YOUR-DOMAIN` below.

| Field | Value |
|---|---|
| Application home page | `https://YOUR-DOMAIN/` |
| Application privacy policy link | `https://YOUR-DOMAIN/privacy` |
| Application terms of service link | `https://YOUR-DOMAIN/terms` |
| Authorized domains | `YOUR-DOMAIN`'s **top private domain**, e.g. `example.com` (no `https://`, no subdomain, no path) |

Also fill in on the same page: **App name** `NoticeFlow`, **User support email**, and **Developer contact email**.

### Why a custom domain
Google requires authorized domains to be domains **you own and can verify** (Search Console). As far as I know it
rejects shared hosting domains such as `*.vercel.app` (they are on the public suffix list), so a Vercel URL on its
own cannot be used. Buy or use a domain, add it in Vercel (Project → Settings → Domains), then add the same
domain in Google Search Console to prove ownership.

If you do not want a domain, leave these four fields empty and stay unverified (only possible if the scope does
not require verification). Google then shows the "unverified app" warning at sign-in, which you click through.

## Fill in the placeholders first

The pages are written from what NoticeFlow actually does, but two things on them are yours to supply:

- `apps/web/public/privacy.html` and `apps/web/public/terms.html`: replace every
  `REPLACE_WITH_YOUR_NAME` and `REPLACE_WITH_CONTACT_EMAIL`.
- The Vercel build **fails on purpose** while any `REPLACE_WITH_*` remains, so these cannot be published by accident.

I am not a lawyer. Read both pages and check they match your situation (for example the server host, and whether
you add more providers) before submitting them to Google. Keep them accurate: if NoticeFlow starts doing
something the policy does not say, update the policy first.

## What the Privacy Policy has to say for Google

Google reviews these points; the page already covers them:

- exactly which Google data is accessed and why (only the NoticeFlow calendar it creates itself),
- the **Limited Use** statement (present, with the link to Google's policy),
- who else processes the data (Supabase, Cloudflare, Vercel, the server host),
- how long data is kept and how to delete it,
- how to revoke access (the Disconnect button, which now revokes at Google, and your Google Account page).

## After the redirect URIs change

When you host the API publicly, add its real HTTPS callback to the OAuth client's **Authorized redirect URIs**,
for example `https://api.YOUR-DOMAIN/oauth/google/callback`, and set `GOOGLE_REDIRECT_URI` to the same value.
Keep `http://localhost:4000/oauth/google/callback` for local development.
