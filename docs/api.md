# HTTP API reference

The React Mini App uses a same-origin JSON API. The [OpenAPI specification](openapi.yaml) defines the requests, responses, and payload fields for that API and the Telegram webhook.

Habit requests accept an optional list of up to eight activity phrases, each up to 80 characters. Omission preserves the stored list and an empty list clears it. When updating activities, include the list read from the dashboard as `expectedActivities`. If the list has changed since that read, the API returns 409 with code `activities_changed` and saves none of the edit. Dashboard and export habits include the list.

## Mini App authentication

Send `window.Telegram.WebApp.initData` as the `X-Telegram-Init-Data` header on each `/api/*` request. The Worker verifies the original Telegram signature and the one-hour lifetime, then requires the configured owner and a private `/start` record. Send JSON objects for request bodies. Responses use `Cache-Control: no-store`. [Client implementation](../src/web/client.ts)

## Operations

- `GET /api/dashboard` returns preferences, local date, delivery state, schedules, habits, goal revisions, and check-ins. A new owner can read the dashboard with a null timezone and date.
- `PUT /api/preferences` sets `timezone` and `weekStartsOn` (`0` for Sunday, `1` for Monday). `PUT /api/ai-preferences` sets `aiLogging` and optionally `aiVoice`. Voice is cleared when text logging is disabled. `PUT /api/coaching` sets `enabled` independently.
- `POST /api/habits` creates a habit. `PUT /api/habits/{id}` edits the name and goal while keeping the habit's unit. `DELETE /api/habits/{id}` archives the habit and cancels its active reminders.
- `POST /api/logs` creates a check-in. `PUT /api/logs/{id}` sets the amount and credited date. `DELETE /api/logs/{id}` removes the entry. Use the log ID returned in the dashboard to edit or delete a check-in.
- `POST /api/schedules` creates a schedule. `PUT /api/schedules/{id}` edits it. `PATCH /api/schedules/{id}` applies `snooze`, `pause`, `resume`, or `cancel`. Include the dashboard's current `revision` when editing or controlling a schedule. Create and edit accept optional plain-text `notes` up to 16,384 Unicode code points. Omitting `notes` during an edit keeps the saved text. An empty string clears it. When the schedule rule stays the same, edits preserve the pending occurrence and its snooze or retry.
- `GET /api/export` returns a versioned JSON snapshot. Its schedules include canceled entries. `DELETE /api/data` requires `{"confirmation":"DELETE"}` and invalidates earlier sessions. Send `/start` and obtain fresh launch data to set up again.

Habit, check-in, and schedule mutations require a saved timezone. Dates use `YYYY-MM-DD` and instant fields use Unix milliseconds unless specified otherwise. Requests use quantities in the habit's units, for example `12.5`. Fields ending in `_milli` in dashboard and export responses store those quantities in thousandths, for example `12500`. Weekday masks use Sunday as bit 0. A Monday-to-Friday mask is `62`. A weekly recap requires exactly one selected day. Schedule `minute` is the local minute of day from `0` to `1439`.

### Retry a check-in

Generate a fresh UUID for each intended entry. For a quick check-in, omit `date` and let the Worker resolve the owner's current date. A client displaying Today can send that date as `expectedToday` to reject a stale view. For backdating, send an explicit `date` when the habit was active. Send at most one of these fields.

```json
{
  "operationId": "52cf5cf3-6b8c-402c-a2a5-38d60db7fa3b",
  "habitId": "5e62488f-d7e4-4fc1-8d44-85757ca52b26",
  "quantity": 12.5
}
```

After a timeout, repeat the same payload with the same `operationId`. A new entry returns `201`, and a matching saved operation returns `200`, even if the date has rolled over since an undated quick check-in. Both successes return `saved: true` and a confirmation `message`. A new entry’s message can include milestones from that save. A conflict returns `409`. The `day_changed` code means the displayed day has changed and the client should refresh Today before starting a new check-in with a fresh operation ID. The rejected operation never creates an entry. If the response reports a conflict or authentication must be refreshed, review History before submitting a new operation.

### Errors

Error bodies have the form `{"error":"message"}`. Use the status and the response message together.

- `400` means the request failed validation. A stale schedule revision also returns `400`. Refresh the dashboard before editing the schedule again.
- `401` means the signed launch was rejected, expired, or is older than a deletion. Reopen from the bot menu.
- `403` means owner setup is incomplete or a different Telegram account tried to access the tracker.
- `404` means the route or method has no handler.
- `409` means the owner must finish setup or the displayed day or prior check-in conflicts with the request.
- `503` indicates maintenance or a temporary Worker failure.

## Telegram webhook

Telegram sends `POST /telegram/webhook` with `X-Telegram-Bot-Api-Secret-Token`. The Worker handles private `message` updates with a human sender and text or a supported voice note. It acknowledges ignored updates with `{"ok":true}` and can return an inline Bot API `sendMessage` response for a chat command. In the owner's private chat it also handles `callback_query` updates for habit choices and returns `answerCallbackQuery`. AI results and scheduled reminders are delivered separately. [Webhook implementation](../src/worker/telegram.ts) · [Telegram Bot API](https://core.telegram.org/bots/api#setwebhook)
