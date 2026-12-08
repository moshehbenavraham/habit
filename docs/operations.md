# Operations and recovery

## Monitor the tracker

- In Cloudflare, review Worker request errors, CPU use and cron invocations, D1 reads and writes, and Workers AI usage against the account's plan. Prefer counts and event categories over request or response bodies.
- In Telegram, use `getWebhookInfo` to check the target, pending update count, and time of the latest delivery error. An old error may remain visible after recovery.
- Use Worker log categories such as `webhook_failure`, `request_failure`, `language_unavailable`, `language_job_failed`, `language_receipts_expired`, `coaching_unavailable`, and `reminder_*`. Review repeated or growing failures alongside cron and provider metrics.
- Record timestamps, deployed versions, migration versions, and redacted errors in the incident record. Keep owner IDs, signed launch data, credentials, and user content private.

## Triage common problems

- **Mini App asks to reopen.** Relaunch from the bot menu. If this persists, confirm the menu points to the expected Worker and the Worker uses the token for that bot. A `403` can indicate a missing owner setting or an account mismatch. A `409` can indicate that the owner needs to send `/start` or set a timezone.
- **Webhook rejects messages.** Check the URL and the shared secret on both sides. A rising queue with `503` can indicate maintenance mode or Worker failures. Preserve queued updates while restoring service.
- **A reminder did not arrive.** Check operator pause, owner delivery status, schedule days and timezone, habit completion, and the occurrence's delivery state. `suppressed` and `expired` can be expected outcomes. If Telegram blocked the bot, ask the owner to unblock it and send `/start`. Treat `uncertain` as potentially delivered. Review the chat and receipt before deciding how to proceed.
- **AI logging or coaching fails.** Check consent, the `AI` binding, quota, and Worker logs. Check **History** before asking the owner to re-enter an activity manually. `/log` and Mini App entry are available while AI is degraded, and a scheduled weekly recap still has deterministic content.

## Roll back a Worker release

1. Identify the last known-good Worker version and confirm it can run against the current D1 schema and bindings. Review the active runtime switches and secrets before choosing the version.
2. Roll back to that version using the Cloudflare Deployments dashboard or `habit_wrangler rollback VERSION_ID` after loading [the deployment CLI function](deployment.md#prerequisites). A Worker rollback leaves D1 data and migrations in place. [Cloudflare Worker rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
3. Verify API and webhook behavior, the current pause switches, cron state, and an owner-authorized check-in. If database recovery is needed, use the procedure below.

## Restore D1 without replaying deliveries

D1 Time Travel restores the selected database in place. Cloudflare currently offers seven days of recovery on Workers Free and 30 days on Workers Paid. Rehearse on a disposable database with synthetic records. [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

1. Enable `MAINTENANCE_MODE` on the affected Worker. Check that API and webhook requests return `503`, let in-flight work finish, and verify the target account, database, and Worker version.
2. Record the current bookmark with `habit_wrangler d1 time-travel info DATABASE_NAME`. Record the target bookmark, target schema version, and applicable migrations. Privately capture the latest `deletion_checkpoint.deleted_at`, post-target `reminder_deliveries` records that may have sent, and affected schedule states and positions. Preserve order and timestamps for owner changes that must survive the recovery.
3. Review the target and the post-target data that the restore will overwrite before running `habit_wrangler d1 time-travel restore DATABASE_NAME --bookmark=BOOKMARK`. Record the undo bookmark returned by Cloudflare.
4. Bring the restored schema to the version the recovery code expects. Before reopening the tracker, honor any owner deletion after the target. In one transactional D1 batch, restore the deletion checkpoint using the recorded timestamp and remove the allowlisted owner row if the restored state predates that deletion. The owner cascade clears restored personal data and dependent jobs. If recreating state after that deletion, use only data confirmed to belong to the later tracker.
5. Reconcile confirmed and uncertain post-target sends by `owner_id`, `schedule_id`, and `occurrence_key`. Treat an interrupted `sending` state as potentially sent. Preserve those occurrences as terminal and advance the affected recurrence where needed so that a restored claim cannot resend them. Reapply schedule edits and cancellations that should survive the restore. Reconcile with the deletion boundary before restoring any owner-specific records.
6. Verify the migration state, deletion cutoff, restored counts or totals, upcoming occurrence dates, and absence of replayable sent or uncertain claims. Keep proactive delivery paused as you clear maintenance and verify an authenticated check-in and webhook processing. Resume delivery once the schedule state and recovery checks agree.

The [original recovery drill](implementation-plan.md#data-recovery-procedure) records the historical test on a disposable D1 database.
