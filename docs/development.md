# Development and contributing

## Run locally

Use Node.js 24 or later and npm. Run commands from the repository root. This setup builds the Mini App, applies all migrations to local D1, and starts Wrangler with synthetic credentials.

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

If you already have a `.dev.vars` file, keep it and confirm that it contains synthetic values for local use. Use the URL printed by Wrangler to open the Mini App shell. Opening that URL outside Telegram shows the launch prompt. Use the automated fixtures for authenticated paths with synthetic Telegram users and local D1. [Fixture helpers](../tests/fixture.ts)

Rebuild frontend assets with `npm run build` after editing the Mini App. Wrangler serves the built `dist/` directory.

## Check a change

The GitHub **Verify** workflow runs on pull requests, including stacked pull requests and base changes, and on pushes to `main`. New PR runs can supersede earlier runs for that PR. Each push to `main` gets its own run. Run its checks locally with the same Node version as the workflow.

```sh
npm run check
npm test
npm run db:local
npm run deploy:preview
```

- `npm run check` type-checks the Worker and web app.
- `npm test` runs the Node test runner. Tests apply the SQL migrations to Miniflare D1 and use synthetic Telegram updates, signed launch data, controlled clocks, and provider doubles. Run one suite with `node --test tests/routing.test.ts`.
- `npm run db:local` applies pending migrations to the local database.
- `npm run deploy:preview` builds and bundles the Worker using Wrangler's dry-run mode.

Exercise both chat and the Mini App when a change touches shared logging, dates, or owner access. For schema changes, cover both a fresh database and an upgrade from the last relevant schema. For delivery changes, cover concurrent ticks, edits or completion before sending, and the difference between a definite rejection and an uncertain send. Check phone and desktop layouts when changing the Mini App.

## Submit a change

Open a pull request against `main` or against the preceding branch in a stack. Explain the behavior that changed and give the checks you ran. Update the user guide for changes visible to the owner, the API reference and schema for HTTP contract changes, and the deployment or operations guide for configuration and recovery changes. Append a migration for schema changes and preserve the order of migrations already applied to deployed databases.

Use synthetic IDs and values in tests, examples, and issue reports. Discuss ordinary bugs in GitHub Issues with reproduction steps, the expected result, and the commit or release you tested. Send sensitive findings privately. [Security reporting](security.md#report-a-security-issue)

Ask the [repository owner](https://github.com/moshehbenavraham) about licensing and redistribution.
