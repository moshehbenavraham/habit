---
name: deploy
description: Release Habit to production on Cloudflare and verify its Telegram bot, Mini App, database and reminders. Use for a requested production rollout, first deployment, or resuming an interrupted release.
---

# Deploy Habit to production

Carry a production deployment request through live verification. A request to preview, explain or edit this skill ends before production writes. Use Bash from the release checkout (WSL on Windows). Follow the repository's [deployment runbook](../../../docs/deployment.md) and [recovery runbook](../../../docs/operations.md).

## Select and verify the release

1. Resolve the requested revision to a Git SHA. For a new release with no revision specified, fetch upstream `main` and use its tip. For a resumed release, use the SHA recorded for that rollout. Inspect the diff since the last known release, including migrations and runtime configuration. Use a clean checkout of the selected SHA. Keep the absolute paths to the operator's ignored `.env` (`release_env`) and this skill's directory (`skill_dir`), which can live outside that checkout.
2. Use Node 24+ and the lockfile. Check GitHub **Verify** for the exact SHA (`gh run list --workflow ci.yml --commit "$sha"`), follow a pending run to its conclusion, and resolve failures before rollout. Use `.dev.vars.example` as `.dev.vars` in the release checkout. The [build verifier](scripts/verify-build.mjs) scans `dist/` and the dry-run bundle for the values in the private environment file.

   ```bash
   npm ci && npm run check && npm test && npm run db:local && npm run deploy:preview &&
     node "$skill_dir/scripts/verify-build.mjs" scan "$release_env"
   ```

3. Load the intended account's private credentials for the pinned CLI. Keep the credential values out of build commands, arguments and logs. Define both functions in the shell where used.

   ```bash
   wr() { node --env-file="$release_env" node_modules/wrangler/bin/wrangler.js "$@"; }
   tg() { node --env-file="$release_env" "$skill_dir/scripts/telegram.mjs" "$@"; }
   wr whoami
   ```

## Identify production and capture recovery state

- Match `CLOUDFLARE_ACCOUNT_ID` to the account authenticated by `wr whoami`. Match the Worker name and D1 UUID in [wrangler.jsonc](../../../wrangler.jsonc) to resources in that account. The existing Worker and DB are both named `habit-tracker`. Confirm the deployed HTTPS origin and the production bot (historically `@track_habitbot`), then assign them to `origin` and `bot`. Investigate an identity mismatch or access error before changing either provider.
- For an existing deployment, use `wr deployments status`, `wr versions view VERSION_ID`, `wr secret list` and `wr d1 info habit-tracker`. Record the active Worker version and traffic allocation, previous Git ref when known, runtime switches and configured secret **names**. Capture the applied schema with `wr d1 execute DB --remote --command "SELECT name FROM d1_migrations ORDER BY id"` and a recovery bookmark with `wr d1 time-travel info habit-tracker`. Preserve any deliberate reminder pause or maintenance state through every deploy, including secret updates. Wrangler's checked-in defaults can overwrite live settings.
- Inspect Telegram with `tg webhook "$origin" "$bot"` and, for a paired owner, `tg menu "$origin" "$bot"`. The [helper](scripts/telegram.mjs) checks bot identity and reports only configuration match, queue depth and last delivery error time for the webhook. Exit 2 means configuration differs, exit 1 means the check failed. Investigate a webhook pointing elsewhere before taking over its traffic.
- **First deployment only.** Use the [first-deployment procedure](../../../docs/deployment.md#first-deployment) on the intended account. Create D1 only after confirming it is absent and provisioning is in scope. Bind its returned UUID to `DB`, retain `AI`, `ASSETS` and the minute cron, and keep reminders paused until pairing and authenticated checks pass. Use that target configuration throughout. Defer checks requiring a live Worker until Wrangler returns its HTTPS origin, then inspect Telegram before connecting it. Investigate a failed lookup on a routine release before considering replacement resources.

## Migrate and publish

1. Read `wr d1 migrations list DB --remote` and inspect every pending SQL file. Check compatibility with the Worker serving traffic. If a migration breaks that Worker, first put the **currently serving code** into maintenance, verify API and webhook return 503, and drain in-flight work. Record a fresh bookmark before the change. Resolve any destructive migration outside the authorized rollout before applying it.
2. Apply reviewed pending migrations with `wr d1 migrations apply DB --remote`, then list again. After a partial failure inspect the ledger and remaining migrations before retrying. If reconnecting during publication, use the resume procedure below before issuing another write.
3. Deploy from the verified checkout and build. For a routine release whose configuration matches the intended live switches, run:

   ```bash
   wr deploy --no-autoconfig --message "Habit $(git rev-parse HEAD)"
   ```

   Where switches must differ from the file, pass the intended string values explicitly (e.g. `--var REMINDER_DELIVERY_PAUSED:true` for setup). Keep maintenance effective until the schema-compatible code is active. Check the reported URL, version, bindings and minute trigger, then confirm the version serving traffic with `wr deployments status`.
4. Preserve existing hosted secrets. For setup or a required repair, install the needed `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` and trusted `TELEGRAM_OWNER_ID` using `wr secret put NAME` with private input. Only the Telegram secrets belong on the Worker. For a new webhook generate one private random secret for both sides. Defer an unknown owner ID until the webhook is connected.
5. For a missing or deliberately changed webhook, ensure the local secret matches the one installed on the Worker, then run `tg webhook "$origin" "$bot" --set`. This sets `/telegram/webhook` for message and callback query updates and preserves the queue. For initial pairing, have the owner send `/whoami` privately if needed, set the confirmed ID on the Worker and in the operator's private environment, then have the owner send `/start`. For a missing or incorrect private menu, run `tg menu "$origin" "$bot" --set` after pairing. Both commands read back the result. Recheck the active Worker version after secret writes. A healthy existing installation needs only the read-only checks.

**Resume after a disconnect.** Compare `wr versions list` and `wr deployments status` with the recorded baseline. Match the release message, SHA, bindings and intended switches to the candidate. If it already serves the intended traffic, skip the upload. If it was uploaded but the baseline still serves traffic, activate the verified version with `wr versions deploy VERSION_ID@100%` for a full rollout. If the upload never landed and the baseline still serves, resume the publish step. Investigate any competing release or unexpected traffic split before changing it. Settings and triggers can lag a successful upload. Inspect live settings and `wr triggers deploy --dry-run --show-diff`, apply any outstanding intended changes, then continue live checks.

## Verify live behavior and close the release

- Run `node "$skill_dir/scripts/verify-build.mjs" live "$origin"` to compare the live HTML and referenced assets with the local build and check both unsigned endpoints for **401**. While maintenance mode is active, pass `--maintenance` to expect **503**. Repeat the Telegram webhook and menu checks and compare queue depth and error time with the preflight.
- Start from a fresh **Tracker** launch in the owner's authorized private Telegram session. WebView URLs and accessibility output can contain signed launch data in `tgWebAppData`. Redact the full launch URL before emitting tool output, and report only the UI controls and results needed for the check. Use named synthetic habits, record their IDs for cleanup, and keep owner records and consent settings intact. Log a check-in through the private bot, reopen Tracker to read it, and correct it in History.
- Exercise changed text, voice or coaching paths with the owner's existing opt-ins. If an owner action is needed, prepare the fixture and request just that action while continuing independent checks. For a delayed text or voice check-in, inspect the matching D1 `language_jobs` state, attempt count and `available_at` without reading message content. Let any scheduled retry finish and check Tracker before asking the owner to resend.
- When delivery is intended to run, clear any temporary rollout pause, redeploy the tested code with the intended final switches, and verify the final active version and endpoints. After cron propagation, schedule one incomplete and one completed test habit for the same future minute in the owner's timezone. The two occurrences can resolve on different ticks. Use D1 `reminder_deliveries` scoped to the test schedule IDs to confirm `sent` with a Telegram receipt and `suppressed` for the completed habit. Confirm both next due times advanced, and cancel both test schedules. After acceptance checks finish, remove the synthetic entries and archive their habits. Use the [release acceptance record](../../../docs/implementation-plan.md#release-acceptance) for first launch.
- For an ambiguous timeout, read back the affected state before repeating a write. If live checks regress, diagnose using redacted errors. When the last good Worker still supports the current schema and bindings, follow the recovery runbook (`wr rollback VERSION_ID`) and verify service again. D1 recovery overwrites live data and requires a separate restore decision and reconciliation of deletions and sends.
- Record the Git SHA, previous and final Worker versions, production URL, D1 migration and bookmark, switches, cron, Telegram health and observed acceptance results. Use the deployment response as the release record unless the project has a designated record for this release. Identify any outstanding owner check or intentionally paused delivery explicitly.
