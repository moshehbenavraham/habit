# Architecture

## Runtime

One Cloudflare Worker serves the built React Mini App, handles the Telegram webhook and Mini App API, and runs a scheduled handler each minute. D1 is the source of truth shared by the bot and dashboard. Workers AI handles consented text, voice, and coaching. Manual logging and deterministic reminder and recap content work with Workers AI unavailable.

```mermaid
flowchart LR
  Owner[Telegram owner] --> Bot[Private bot chat]
  Owner --> MiniApp[React Mini App]
  Bot -->|Webhook| Worker[Cloudflare Worker]
  MiniApp -->|Signed launch data| Worker
  Cron[Minute trigger] --> Worker
  Worker --> D1[(D1)]
  Worker -->|Opt-in processing| AI[Workers AI]
  Worker -->|Replies and reminders| Bot
```

- [Worker entry point](../src/worker/index.ts) routes HTTP requests and scheduled work. [Wrangler configuration](../wrangler.jsonc) binds assets, D1, and Workers AI.
- [Worker modules](../src/worker/) authenticate requests, validate writes, manage receipts, and call providers.
- [Domain modules](../src/domain/) contain date, progress, streak, and recurrence functions. The Worker and the Mini App use the same habit and calendar rules.
- [Web modules](../src/web/) render Today, Habits, History, and Settings. The app reads a dashboard snapshot after mutations. The API returns the owner's history in that snapshot without pagination.

## Data model

- `owners` stores the authorized Telegram ID, private chat ID, calendar and AI preferences, and delivery state.
- `habits` stores habit identity, name, unit, and active dates. `habit_goals` keeps effective-dated targets and weekday masks.
- `submissions` records client operation keys and validated check-in events. `habit_logs` stores individual amounts and credited dates.
- `schedules` stores local recurrence, revision, and next due time. `reminder_deliveries` tracks each occurrence and the outcome of delivery.
- `language_jobs` holds short-lived input and recovery state. `weekly_coaching` caches tips by the report week and aggregate input fingerprint.
- `deletion_checkpoint` holds the latest deletion timestamp outside the owner cascade so older requests stay invalid after the owner starts again.

Quantities are stored as integers in thousandths of the habit unit. A credited date is a calendar date in the owner's timezone. Instant fields such as `occurred_at` are Unix milliseconds. A habit is active from `active_from` through the day before `archived_on`. Goals are selected by their effective local date. The weekdays mask uses Sunday as bit 0 and Saturday as bit 6, independent of the owner's first day of the week. [SQL migrations](../migrations/)

## Check-ins and retries

Manual Telegram updates deduplicate on the update ID. Mini App check-ins use a client-generated `operationId`, and retries with conflicting details receive `409`. A D1 batch writes the receipt and validated events together. Session and deletion checks guard writes so stale requests cannot populate a recreated tracker.

AI jobs take a lease before processing. The Worker validates model output against the habit, date, unit, and evidence in the message before saving. An accepted result can be recovered without repeating inference. Queued work and in-progress deliveries are revisited by the scheduled handler, which gives AI recovery first access every fifth minute.

## Reminder delivery

A schedule has a local wall-clock rule and a persisted next occurrence. A claim uses the local habit date and minute, or the start of the recap week, as its occurrence key. Schedule revisions invalidate stale claims when the owner edits, pauses, snoozes, or cancels. A habit send checks the latest progress in the same database statement that marks the occurrence as sending.

The normal delivery budget is one attempt per tick, with a two-attempt path for older trackers that have more than 12 enabled schedules. Telegram-confirmed rate limits retry within the occurrence window. An interrupted or ambiguous send becomes `uncertain` and stays terminal to avoid duplicate messages. A Telegram block disables proactive delivery until the owner sends `/start` again. [Delivery implementation](../src/worker/reminder-delivery.ts)
