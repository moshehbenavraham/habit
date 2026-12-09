# Security and privacy

## Access

Habit is designed for a single Telegram owner. The Worker checks the configured webhook secret and accepts tracker commands from the allowlisted human sender in a private chat. During pairing, an unset owner ID lets a private sender use `/whoami` to learn their own ID.

The Mini App sends Telegram's signed launch data to the Worker. The Worker verifies the signature with the bot token, checks the one-hour age limit and owner ID, and requires a private `/start` record. API responses use `Cache-Control: no-store`. Opening the public app shell outside Telegram offers access to the interface only. [Telegram Mini App validation](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app)

## Data and retention

- **Tracker data** lives in Cloudflare D1. It includes the authorized Telegram account and chat IDs, preferences, habits and their activity phrases, goals, amounts, local dates, schedules, and the receipts needed for retries and delivery.
- **Text and voice processing** require separate choices in Settings, with voice dependent on text logging. With text logging on, Workers AI receives the submitted text or transcript, any clarification, relevant habit IDs, names, units and activity phrases, and local date context. With voice enabled, the Worker fetches the audio from Telegram, limits its size and duration, and sends it to Workers AI for transcription. The Worker holds the audio in memory during processing.
- **Temporary input** such as raw text, voice references, transcripts, clarification answers, and pending habit choices can live in D1 for recovery. A job's processing window is 30 minutes. Completion, revocation, or expiry cleanup clears temporary input. Expiry cleanup depends on the scheduled Worker running. Accepted check-ins remain in tracker history.
- **Weekly coaching** is an independent opt-in. It shares an aggregate recap and goals with Workers AI. The Worker caches the resulting tip. Turning coaching off clears cached tips.
- **Export** downloads a versioned JSON snapshot of preferences, habits, goals, check-ins, and schedules. Store it privately. **Delete tracker data** removes the owner's live D1 records and leaves a timestamp to invalidate earlier launches and Telegram updates. Telegram chat history and personal exports have their own lifecycles.
- **Recovery copies** can persist for the Cloudflare Time Travel window, which is seven days on Workers Free. The restore runbook requires honoring later deletions before reopening the tracker. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) · [Habit recovery runbook](operations.md#restore-d1-without-replaying-deliveries)

## Protect credentials

Keep the Cloudflare API token scoped to the account and operations you use. Keep the Telegram bot token, the webhook secret, and the owner ID in Worker secrets. Treat signed launch data as a temporary credential. Use synthetic values in local development and restrict access to operator exports, backups, and logs. If a credential is exposed, rotate it, update all consumers, and verify the webhook and owner login again. [Deployment setup](deployment.md)

## Report a security issue

Contact the repository owner or deployment operator privately. Include the affected deployment or revision, the behavior you observed, impact, and the minimum information needed to investigate. Redact secrets and personal data from messages and attachments. For an operational incident, use [the recovery runbook](operations.md).
