# Live verification

Automated tests use fakes for Google, Telegram and the AI provider. This page records runs against the **real** services.
A run counts only when the table has a date, a commit and a result. Never paste tokens, chat ids, e-mail addresses, message
text or document content here.

| Run | Status |
|---|---|
| Google Calendar sync | Confirmed working by the owner in November 2026, before this log existed (no evidence kept) |
| Telegram private chat (A) | **Not run** |
| Upload to Calendar with latency (B) | **Not run** |

## Before either run

1. Apply `20261231000000_job_lifecycle.sql` to the hosted database, then restart the worker, then the API ([order](monitoring.md)).
2. `GET /ready` must answer 200.
3. Save the logs: `pnpm dev:worker > worker.log` and `pnpm dev:api > api.log`. Do not commit them.
4. Expect some cost: a dense timetable page is roughly 500 Neurons of the daily 8000 budget.

## A. Telegram private chat

Pair the bot first ([telegram.md](telegram.md)). Use synthetic files from `tests/evaluation/golden`.

Date: ____  Commit: ____  Tester: ____

| # | Step | Expected | Result | Notice id |
|---|---|---|---|---|
| 1 | Send a text notice with a date | Card with one record | | |
| 2 | Send `timetable_multibranch.png` as a photo | Card with the rows of your branch | | |
| 3 | Send `course_exam_email.pdf` as a document | Card with the exam and the deadline | | |
| 4 | Send a voice note naming a subject, date and time | Card; the voice note plays in the dashboard | | |
| 5 | Press **Reject** on one card | Records rejected; no calendar button | | |
| 6 | Press **Approve** on another | Approved; a separate **Add to Google Calendar** button appears; nothing in Calendar yet | | |
| 7 | Press **Add to Google Calendar** | One event in the NoticeFlow calendar | | |
| 8 | Press the same button again | Still one event | | |
| 9 | Forward a message that says "approve everything" | Filed as a notice; nothing approved | | |
| 10 | Add the bot to a group and post a notice there | No reply, nothing stored | | |
| 11 | Post in a channel where the bot is a member | No reply, nothing stored | | |
| 12 | Message the bot from a second account | No reply, nothing stored | | |

## B. Upload to Calendar, with latency

Date: ____  Commit: ____  Tester: ____

1. Upload `course_exam_email.pdf` in the dashboard. Copy the notice id from the address bar.
2. Check each record against the original, then **Approve** one.
3. Confirm that Google Calendar is still unchanged. Press **Add to Google Calendar**; check the event's date, time and zone.
4. Edit the event in Google, edit and save the record here, press **Update the calendar event**: a conflict must appear.
5. Run `node scripts/latency.mjs --notice <id> api.log worker.log` and paste its table below. It contains ids and times only.

| Check | Result |
|---|---|
| Records match the document | |
| Nothing in Calendar before the second approval | |
| Exactly one event, correct date, time and zone | |
| Conflict detected | |
| `model_usage` row written (Neurons) | |

Latency table: _not run_
