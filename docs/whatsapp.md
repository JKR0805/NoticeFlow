# WhatsApp intake

**Status (2026-11-14): switched off.** NoticeFlow's WhatsApp support uses Meta's official **WhatsApp Business
Cloud API**. During the first live test, Meta disabled the NoticeFlow app and its WhatsApp Business account for
"breach of Terms of Acceptable Use". No reason beyond that was given. NoticeFlow never sent a message, so the
likely triggers are the two policy questions this guide always warned about (below).

The code is still in the repository, fully tested against a fake Meta, and does nothing unless
`WHATSAPP_WEBHOOK_ENABLED=true`. Uploads are the supported way to get notices in today; a Telegram bot (plan §8A) is next.

Do **not** create new Meta apps, business accounts or numbers to get around the decision: that is evading an
enforcement action and can get your personal Facebook/WhatsApp accounts restricted too. If you want to contest
it, use the review/appeal link in Meta's notice and describe the app honestly.

## Why Meta's official API is a poor fit

1. **Business-only terms.** The WhatsApp Business Platform is for businesses talking to their customers. A
   private organiser for one student does not obviously qualify.
2. **AI-provider restriction.** Meta's terms restrict using the platform to provide AI services where AI is the
   main function, and since 15 January 2026 general-purpose AI chatbots are banned from the Business API. NoticeFlow
   is narrower (it answers nothing, it just reads forwarded notices), but Meta decides, and in this case it did.
3. **Unpublished apps** only receive test webhooks from the dashboard. Going Live needs public policy pages, and
   real use beyond the test number needs Business Verification (company documents).

## Unofficial libraries (evaluated, not adopted)

Libraries such as **Baileys** and **whatsapp-web.js** connect to WhatsApp the way WhatsApp Web does: you link a
normal WhatsApp account as a "linked device" by scanning a QR code, and the library receives that account's
messages. They avoid Meta's business review entirely. They were evaluated for NoticeFlow and **not adopted**.

| | Baileys | whatsapp-web.js |
|---|---|---|
| How it works | Speaks WhatsApp's multi-device WebSocket protocol directly (TypeScript) | Drives a real WhatsApp Web page in headless Chromium (Puppeteer) |
| Footprint | Small Node process, no browser | Chromium per session (hundreds of MB of RAM) |
| Fit for "receive forwarded notices" | Technically good | Works, heavy |

**Why not:**

- **It breaks WhatsApp's Terms of Service** for consumer accounts. Both projects say they are not affiliated with
  WhatsApp and that accounts can be blocked. Ban risk is real and unpredictable. Most reported bans follow bulk
  or automated *sending*, which NoticeFlow would never do, but there is no reliable public data on ban rates for
  receive-only use. A ban would cost you that WhatsApp number.
- **It is all-or-nothing access.** A linked-device session can read *every* chat on that account, not just the
  notices you forward. Its credentials are as sensitive as your phone. This contradicts NoticeFlow's least-privilege
  design.
- **Supply-chain risk.** In December 2025 a malicious npm package, `lotusbail`, posing as a Baileys fork,
  worked normally while stealing WhatsApp session tokens and messages and linking an attacker's device
  (downloaded more than 56,000 times). Uninstalling it did not unlink the attacker.
- **It breaks without warning** when WhatsApp changes its protocol, and fixes depend on volunteers.
- **Meta has just disabled this project's account.** Moving to an unofficial client right after an enforcement
  action makes further restrictions more likely, not less.

**If you decide to try it anyway** (your number, your risk), the only design worth considering is:

1. A **separate, dedicated number** (spare SIM), never your personal one. You forward notices to it.
2. **Receive-only:** the adapter has no code path that sends, reads receipts, or marks messages as read.
3. **Same pipeline as the Cloud API adapter:** sender allowlist, unknown senders quarantined and never opened,
   media identified by content, size caps, one transaction for receipt + source + job.
4. **The session is a secret:** encrypted at rest like the Google token, never in the repo, never logged. Check
   **Linked devices** in WhatsApp regularly.
5. **The real package, pinned:** the official Baileys package from the WhiskeySockets project, at an exact
   version, installed from the lockfile, with its source checked against the GitHub repository. No forks.
6. A separate process from the API, so a protocol break cannot take the rest of NoticeFlow down.

## Better options

- **Telegram bot (planned next, plan §8A, milestones M6–M7):** Telegram's Bot API allows personal bots and
  replies. Forward a notice, a photo, a PDF or a voice note to your own bot; it also answers questions about
  your records, keeps a to-do list and sends reminders.
- **Email forwarding (plan milestone M8):** forward notice emails to an address on a domain you own, via
  Cloudflare Email Routing and an Email Worker. Needs a domain, which Google verification needs anyway.

## The Cloud API adapter (reference)

What exists in `services/api/src/modules/whatsapp` and `src/queue/ingest.ts`, in case Meta ever approves the use:

- **Webhook** (`GET`/`POST /webhooks/whatsapp`, mounted only when enabled): verify-token handshake; the
  `X-Hub-Signature-256` HMAC is checked over the raw request bytes before parsing (unsigned or forged → 401,
  nothing stored); each message is recorded in one transaction (receipt, source, job, queue message);
  redeliveries are no-ops; the webhook never calls Meta or downloads media.
- **Unknown senders** are quarantined: no body stored, media never fetched, listed in Settings with an Allow button.
- **Media** is downloaded afterwards by the `ingest` queue consumer: capped download, checksum check, type
  identified from content (PDF/PNG/JPEG/WEBP only), exact duplicates marked "Duplicate".
- **Text messages** are extracted directly; captions on images/PDFs are passed to extraction as a note on the file (same as Telegram).
- **Date anchor:** "tomorrow" in a forward is resolved against when Meta received it.

## Full setup, if Meta ever approves this use

Kept for reference. **Do not do this with a new Meta account** to get around the earlier decision; only
with Meta's explicit approval (for example after a successful appeal). Meta's dashboard changes often;
the names below are what it showed in November 2026.

### 1. Create the Meta app (test number)

1. Create or use a Meta developer account at developers.facebook.com → **My Apps** → create an app with
   the **WhatsApp** business-messaging use case.
2. Open the WhatsApp use case: left sidebar **Use cases → Customize** on "Connect with customers through
   WhatsApp" (older layouts: sidebar **WhatsApp**). Its sub-menu has **API Setup** and **Configuration**.
3. **API Setup:** Meta gives you a **test number** (shown in the **From** field, e.g. `+1 555 …`) and its
   **Phone number ID**. Under **To → Manage phone number list**, add your own WhatsApp number (up to 5);
   Meta sends a confirmation code to it on WhatsApp.
4. **App settings → Basic:** copy the **App secret**.
5. **Access token:** API Setup can generate a temporary token (expires in about 24 hours). For anything longer,
   create a **System User** in Business Settings with only the WhatsApp permissions.
6. Note a currently supported **Graph API version** (for example `v21.0`).

You do **not** need anything on **App Review → Permissions and features**: `whatsapp_business_messaging`
and `whatsapp_business_management` at "Ready for testing" are enough for the test number. Do not register a
real number ("Add phone number") or start Business Verification without Meta's approval of the use case.

### 2. Configure NoticeFlow

In the repo-root `.env` (git-ignored; never paste these into chat):

```
WHATSAPP_WEBHOOK_ENABLED=true
WHATSAPP_VERIFY_TOKEN=<a long random string you invent>
WHATSAPP_APP_SECRET=<App secret from step 1.4>
WHATSAPP_ACCESS_TOKEN=<token from step 1.5>
META_GRAPH_API_VERSION=<version from step 1.6>
```

Generate the verify token with `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.
Restart the API. If anything above is missing it refuses to start and names the missing setting.

### 3. Make the webhook reachable over HTTPS

Meta calls your server, so it needs a public HTTPS address. For testing, tunnel to the local API:
`cloudflared tunnel --url http://localhost:4000` (or `ngrok http 4000`). A quick tunnel's address changes every
time it restarts; update Meta's callback URL when it does. Every route except the webhooks and the Google
callback requires your sign-in. Do **not** expose the Python worker.

Self-check: `https://<tunnel-host>/webhooks/whatsapp` should answer **403** without the verify token. A **404**
means the webhook is not enabled or the API was not restarted.

### 4. Register the webhook with Meta

1. **Configuration → Webhook → Edit** (some versions show the fields directly).
2. **Callback URL:** `https://<tunnel-host>/webhooks/whatsapp`, the full path, not just the host.
   **Verify token:** exactly your `WHATSAPP_VERIFY_TOKEN`. Click **Verify and save**: a green tick means the
   handshake worked.
3. **Webhook fields → Manage:** subscribe to **messages** (it covers text, images and documents).

### 5. Allow your number, then test

1. In NoticeFlow, **Settings → WhatsApp**: add your number with its country code, digits only
   (`919876543210`). Only numbers on this list are processed; others are set aside unopened and listed there
   with an Allow button.
2. From your phone, message the test number: a text, then an image, then a PDF. Each should appear in the
   Inbox within seconds.
3. While the app is **unpublished**, Meta may deliver only the dashboard's **Test** webhooks, not real
   messages. Going **Live** needs public Privacy Policy / Terms / data-deletion URLs (the site's `/privacy`,
   `/terms` and `/privacy#data-deletion`), a category and an icon.

If nothing arrives, check in order: the API log (it says when a webhook is rejected), the `messages`
subscription, your number on both allowlists (Meta's recipient list and NoticeFlow's), and the unpublished
state. A **401** in Meta's delivery log means `WHATSAPP_APP_SECRET` does not match the app.

## Sources

- [Baileys / whatsapp-web.js ban risk overview (2026)](https://www.pipes.bot/blog/evolution-api-vs-waha-vs-baileys-whatsapp-ban-risk)
- [WhatsApp API and automation, 2026 analysis (no reliable ban-rate statistics)](https://zylos.ai/research/2026-01-26-whatsapp-api-automation/)
- [Official vs unofficial WhatsApp APIs](https://wa.genuka.com/en/docs/compare/unofficial-whatsapp-apis)
- [Baileys vs whatsapp-web.js architecture](https://gustavogarcia.tech/en/articles/event-driven-whatsapp-automation-baileys-whatsapp-web-js)
- [The Hacker News: fake WhatsApp API package on npm steals messages (lotusbail)](https://thehackernews.com/2025/12/fake-whatsapp-api-package-on-npm-steals.html)
- [Koi Security's original lotusbail analysis](https://koi.ai/blog/npm-package-with-56k-downloads-malware-stealing-whatsapp-messages)
- [Meta: WhatsApp Cloud API get started](https://developers.facebook.com/docs/whatsapp/cloud-api/get-started/)
