# WhatsApp intake

**Status (2026-11-14): switched off.** NoticeFlow's WhatsApp support uses Meta's official **WhatsApp Business
Cloud API**. During the first live test, Meta disabled the NoticeFlow app and its WhatsApp Business account for
"breach of Terms of Acceptable Use". No reason beyond that was given. NoticeFlow never sent a message, so the
likely triggers are the two policy questions this guide always warned about (below).

The code is still in the repository, fully tested against a fake Meta, and does nothing unless
`WHATSAPP_WEBHOOK_ENABLED=true`. Uploads (and, later, email forwarding) are the supported ways to get notices in.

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

- **Email forwarding** (plan milestone M6): forward notice emails (and photos as attachments) to an address on
  a domain you own, via Cloudflare Email Routing and an Email Worker. Fully within the terms of every service
  involved. Needs a domain, which Google verification needs anyway.
- **Telegram bot:** Telegram's Bot API allows personal bots. Forwarding a notice to your own bot gives the same
  experience as WhatsApp forwarding, with an official, free API. Same adapter shape as the WhatsApp one.

## The Cloud API adapter (reference)

What exists in `services/api/src/modules/whatsapp` and `src/queue/ingest.ts`, in case Meta ever approves the use:

- **Webhook** (`GET`/`POST /webhooks/whatsapp`, mounted only when enabled): verify-token handshake; the
  `X-Hub-Signature-256` HMAC is checked over the raw request bytes before parsing (unsigned or forged → 401,
  nothing stored); each message is recorded in one transaction (receipt, source, job, queue message);
  redeliveries are no-ops; the webhook never calls Meta or downloads media.
- **Unknown senders** are quarantined: no body stored, media never fetched, listed in Settings with an Allow button.
- **Media** is downloaded afterwards by the `ingest` queue consumer: capped download, checksum check, type
  identified from content (PDF/PNG/JPEG/WEBP only), exact duplicates marked "Duplicate".
- **Text messages** are extracted directly; captions on images/PDFs are stored but not read by extraction.
- **Date anchor:** "tomorrow" in a forward is resolved against when Meta received it.

Configuration (all required when enabled; the API refuses to start otherwise):

```
WHATSAPP_WEBHOOK_ENABLED=true
WHATSAPP_VERIFY_TOKEN=<long random string>
WHATSAPP_APP_SECRET=<Meta app secret>
WHATSAPP_ACCESS_TOKEN=<System User token with WhatsApp permissions>
META_GRAPH_API_VERSION=<e.g. v21.0>
```

Setup outline: Meta app with the WhatsApp product → in the WhatsApp use case, **Configuration → Webhook**:
callback `https://<api-host>/webhooks/whatsapp` and the verify token → subscribe to the **messages** field →
**API Setup → To → Manage phone number list** to add your number → allow your number in NoticeFlow Settings.
A public HTTPS address is required (a `cloudflared` quick tunnel works for testing, but its address changes on
every restart).

## Sources

- [Baileys / whatsapp-web.js ban risk overview (2026)](https://www.pipes.bot/blog/evolution-api-vs-waha-vs-baileys-whatsapp-ban-risk)
- [WhatsApp API and automation, 2026 analysis (no reliable ban-rate statistics)](https://zylos.ai/research/2026-01-26-whatsapp-api-automation/)
- [Official vs unofficial WhatsApp APIs](https://wa.genuka.com/en/docs/compare/unofficial-whatsapp-apis)
- [Baileys vs whatsapp-web.js architecture](https://gustavogarcia.tech/en/articles/event-driven-whatsapp-automation-baileys-whatsapp-web-js)
- [The Hacker News: fake WhatsApp API package on npm steals messages (lotusbail)](https://thehackernews.com/2025/12/fake-whatsapp-api-package-on-npm-steals.html)
- [Koi Security's original lotusbail analysis](https://koi.ai/blog/npm-package-with-56k-downloads-malware-stealing-whatsapp-messages)
- [Meta: WhatsApp Cloud API get started](https://developers.facebook.com/docs/whatsapp/cloud-api/get-started/)
