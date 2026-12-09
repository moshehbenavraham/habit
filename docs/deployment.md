# Deployment

## Prerequisites

Use Node.js 24 or later, access to the intended Cloudflare account, and a dedicated Telegram bot from BotFather. Use the repository's pinned Wrangler version. Keep test deployments on a separate Worker, D1 database, and Telegram bot.

Copy [`.env.example`](../.env.example) to `.env` and fill in the Cloudflare account ID, the scoped API token, and the bot credentials. The Cloudflare credentials authenticate your local CLI. The three `TELEGRAM_*` values belong in the hosted Worker's secrets. Keep the real values and signed launch data out of the frontend build, commit, and logs. [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

The commands below use a shell function to load the private `.env` for the pinned CLI. Run them from the repository root after `npm ci`.

```sh
habit_wrangler() {
  node --env-file=.env node_modules/wrangler/bin/wrangler.js "$@"
}
habit_wrangler whoami
```

## First deployment

1. Confirm the authorized account, then create a database using `habit_wrangler d1 create habit-tracker`. In [`wrangler.jsonc`](../wrangler.jsonc), set your Worker name, D1 database name and ID, and retain the `DB` and `AI` binding names. The checked-in database ID is for the existing Habit deployment. For a new deployment, use the ID returned by the create command. The `ASSETS` binding serves `dist/`.
2. Set `REMINDER_DELIVERY_PAUSED` to `"true"` in the target Worker configuration during setup. Use [local verification](development.md#check-a-change), then review `habit_wrangler d1 migrations list DB --remote`. Apply pending migrations to that confirmed target and deploy the built Worker.

   ```sh
   habit_wrangler d1 migrations apply DB --remote
   npm run build
   habit_wrangler deploy --no-autoconfig
   ```

3. Set the bot token and webhook secret with `habit_wrangler secret put TELEGRAM_BOT_TOKEN` and `habit_wrangler secret put TELEGRAM_WEBHOOK_SECRET`. Enter each value at its prompt. Use a fresh webhook secret generated with `openssl rand -hex 32`.
4. Call Telegram's `getWebhookInfo` to check the existing target. Call `setWebhook` with the deployed HTTPS endpoint, the same secret, and the message and callback query update types. Preserve any queued updates during a routine change. The following payload shows the required fields. Substitute your hostname and secret in a private request. [Telegram setWebhook](https://core.telegram.org/bots/api#setwebhook)

   ```json
   {
     "url": "https://YOUR-WORKER-HOST/telegram/webhook",
     "secret_token": "YOUR_PRIVATE_WEBHOOK_SECRET",
     "allowed_updates": ["message", "callback_query"],
     "drop_pending_updates": false
   }
   ```

5. If you need to find the owner's numeric Telegram ID, ask the owner to send `/whoami` in private while the owner secret is unset. Confirm the number through that trusted interaction. Set `TELEGRAM_OWNER_ID` with `habit_wrangler secret put TELEGRAM_OWNER_ID`. Have the configured owner send `/start` in private.
6. Use Telegram's `setChatMenuButton` with the owner's private chat ID and a `menu_button` of type `web_app`, text `Tracker`, and `web_app.url` set to the Worker's HTTPS root. Confirm the menu using `getChatMenuButton`. [Telegram menu button API](https://core.telegram.org/bots/api#setchatmenubutton)

## Release an update

1. Record the previous Worker version, Git ref, D1 schema version, and recovery bookmark. Review the release diff and pending migrations. Decide whether the existing Worker can run against the new schema during rollout. Use [the recovery runbook](operations.md#roll-back-a-worker-release) if the schema requires a maintenance window or the update fails.
2. After Verify passes on the intended revision, apply any reviewed remote migrations, run `npm run build`, and use `habit_wrangler deploy --no-autoconfig`. Use the reviewed production configuration, including pause flags.
3. Confirm the HTTPS root serves the Mini App, an unauthenticated dashboard request returns `401`, and a `POST` to the webhook without the secret returns `401`. Check Telegram's webhook target, pending update count, and recent delivery errors. After deploying the Worker that handles habit buttons, register both update types with the same secret and preserve pending updates. Complete a manual check-in in the owner's private chat, verify it in the Mini App, and correct it there.
4. When ready for scheduled delivery, set `REMINDER_DELIVERY_PAUSED` back to `"false"` in the target configuration and deploy it. Schedule an incomplete habit and a completed habit for the same test window. Confirm the incomplete one sends and the completed one is skipped. Exercise text, voice, and weekly coaching in an authorized environment if the release changes those features.
5. Record the deployed Git ref, Worker version, migration state, and observed verification results in the release record. [Historical release evidence](implementation-plan.md#v010-deployment)

## Runtime switches

- `REMINDER_DELIVERY_PAUSED="true"` pauses proactive reminders and recaps. The API, chat commands, and AI check-in processing stay available.
- `MAINTENANCE_MODE="true"` returns `503` for `/api/*` and the Telegram webhook and skips scheduled work. Static assets remain available. Use it before D1 recovery and drain work already in flight.

Use Worker variables for both switches. Set a switch back to `"false"` when the runbook calls for resuming that work. Check the deployed values after a rollback.
