# Connecting Google Calendar

NoticeFlow adds approved records to a **dedicated "NoticeFlow" calendar** in your Google account. It uses
the narrowest permission Google offers for that: `calendar.app.created` (create a calendar and manage
events **only on calendars the app created**). It cannot read or change your other calendars.

Google's console menus change from time to time; follow the current wording if it differs.

## 1. Create the Google Cloud project

1. Go to <https://console.cloud.google.com/> and create a project (for example "NoticeFlow").
2. **APIs & Services → Library →** search "Google Calendar API" → **Enable**.

## 2. Configure the OAuth consent screen

1. **APIs & Services → OAuth consent screen** (may be called "Google Auth Platform").
2. User type: **External**. App name: NoticeFlow. Support and developer email: your own.
3. **Scopes:** add `https://www.googleapis.com/auth/calendar.app.created`.
   If it is not offered in the list, use "Add manually" and paste it. If Google will not accept it for
   your project, tell me: the fallback is `.../auth/calendar.events` (broader) and I will change the
   `GOOGLE_CALENDAR_SCOPE` setting and re-check the behaviour.
4. **Publishing status: set it to "In production".**
   > While an External app is in **Testing** status, Google expires its refresh tokens after **7 days**,
   > so Calendar sync would silently stop working every week. An unverified personal app in production
   > shows a "Google hasn't verified this app" warning when you sign in. For your own account you can
   > click **Advanced → Go to NoticeFlow (unsafe)**. Re-check Google's current rules for unverified apps.
5. You do not need to submit for verification for personal use with only yourself as the user.

## 3. Create the OAuth client

1. **APIs & Services → Credentials → Create credentials → OAuth client ID.**
2. Application type: **Web application**.
3. **Authorized redirect URIs:** add exactly
   `http://localhost:4000/oauth/google/callback`
   (it must match `GOOGLE_REDIRECT_URI` character for character; use your real API URL if you deploy).
4. Create. Copy the **Client ID** and **Client secret**.

## 4. Put them in `.env` (repo root, git-ignored)

```
GOOGLE_CLIENT_ID=...apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=http://localhost:4000/oauth/google/callback
TOKEN_ENCRYPTION_KEY=...   # already generated for local dev; base64 of 32 random bytes
```

Never paste these into chat, commit them, or put them in the web app's `VITE_*` variables.
Restart the API (`pnpm dev:api`). The API log says whether Google is configured.

## 5. Connect

1. `pnpm dev:web`, sign in, and click **Connect Google Calendar** on the Inbox page.
2. Approve the permission on Google's screen. You are sent back to NoticeFlow.
3. A calendar named **NoticeFlow** appears in Google Calendar. Open a notice, approve a dated record,
   then use **Add to Google Calendar**.

## Notes

- **Two approvals.** Approving a record never touches Calendar. Adding to Calendar is a second,
  explicit click, recorded in the audit trail.
- **No duplicates.** Each event gets an id derived from the record, so a retried request cannot create a
  second event. If you edit an event inside Google Calendar, NoticeFlow will not overwrite it silently:
  it shows a conflict and asks which version to keep.
- **Disconnecting** removes the stored token. Events already created stay in your calendar.
- **Refresh tokens are encrypted** at rest (AES-256-GCM) with `TOKEN_ENCRYPTION_KEY`. Losing or
  changing the key means you must reconnect.
