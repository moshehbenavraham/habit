![Habit banner with a paper plane, chat bubble, and seven-day progress chart](docs/assets/habit-readme-banner.webp)

[![Verify workflow on main](https://github.com/moshehbenavraham/habit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/moshehbenavraham/habit/actions/workflows/ci.yml)
[![Telegram Mini App](https://img.shields.io/badge/Telegram-Mini_App-176A94?logo=telegram&logoColor=white)](#use-habit-in-telegram)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-A74712?logo=cloudflare&logoColor=white)](#how-it-works)
[![Cloudflare D1](https://img.shields.io/badge/Database-D1-185642?logo=cloudflare&logoColor=white)](migrations/)
[![Opt-in Workers AI](https://img.shields.io/badge/Workers_AI-Opt--in-185642?logo=cloudflare&logoColor=white)](#privacy-and-ai)
[![React 19](https://img.shields.io/badge/React-19-176A94?logo=react&logoColor=white)](src/web/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](src/)
[![Node.js 24 or newer](https://img.shields.io/badge/Node.js-24%2B-356246?logo=nodedotjs&logoColor=white)](#local-development)

# Habit

**A private, secure, full-stack habit tracker for one person, built around Telegram, powered by Cloudflare.  Designed to run end-to-end completely FREE.** Log an activity in chat, see your progress in the Mini App, and get a nudge when a scheduled habit is still due. Habit works with a standard (free) Telegram account and is designed for Cloudflare’s free tier.

[Use Habit](#use-habit-in-telegram) · [Architecture](#how-it-works) · [Privacy](#privacy-and-ai) · [Develop locally](#local-development) · [Deploy](#deployment)

## Use Habit in Telegram

![Telegram chat with habit check-ins and reminders alongside the Mini App showing two completed habits](docs/assets/habit-tracker-app.png)

1. As the configured owner, send `/start` to [@track_habitbot](https://t.me/track_habitbot) in private and open **Tracker** from its menu. For your own deployment, use the bot you configured.
2. Set your time zone in **Settings**, then create a habit under **Habits**. For example, create **Walk** with a target of **20 minutes per day** and pick the days you want to track it.
3. Send `/log 12 Walk` to record 12 minutes. Send `/today` or open **Today** in the Mini App to see your progress.

- **Today** shows progress toward scheduled goals and lets you add a quick check-in.
- **Habits** lets you set daily or weekly targets, choose scheduled days, and archive habits while keeping their history.
- **History** shows weekly charts, totals, and streaks. You can also correct or remove past entries.
- **Settings** lets you schedule local-time reminders and weekly recaps, snooze a reminder for 15 minutes, and manage AI preferences and data controls. Weekly recaps cover the previous complete week.

| Send in chat | What it does |
| --- | --- |
| `/start` | Set up the owner’s private chat or re-enable delivery after reconnecting. |
| `/timezone Asia/Jerusalem` | Set the time zone used for credited dates and schedules. |
| `/habits` | List active habits. |
| `/log 12 Walk` | Add 12 in the habit’s configured unit. Fractional amounts such as `12.5` also work. |
| `/log 12 Walk @YYYY-MM-DD` | Credit an earlier date when the habit was active. Replace `YYYY-MM-DD` with the date. |
| `/today` | Show progress on today’s scheduled habits. |
| `/clarify <entry number> <answer>` | Answer a follow-up the bot asked about an AI check-in. |

## How it works

One Cloudflare Worker serves the React Mini App and its API, accepts Telegram webhooks, and runs a minute-by-minute scheduled handler. Both check-in paths use the same D1 database. The scheduled handler checks whether a habit still needs a reminder just before sending.

```mermaid
flowchart TB
    accTitle: Habit architecture
    accDescr: Telegram chat and the Mini App use one Cloudflare Worker backed by D1. A minute trigger runs reminders and check-in recovery. Workers AI handles enabled AI features.

    chat(["Telegram bot chat"]) <-->|"Check-ins and reminders"| worker
    app(["Telegram Mini App"]) <-->|"Dashboard and check-ins"| worker

    worker["<b>Cloudflare Worker</b><br/>Bot webhook · Mini App API<br/>Minute cron for reminders and retries"]
    worker <--> db[("<b>D1</b><br/>Habits, logs, schedules")]
    worker -.->|"Opt-in"| ai["<b>Workers AI</b><br/>Text, voice, coaching"]

    classDef surface fill:#f7f7ef,stroke:#839987,color:#16352a,stroke-width:1.5px
    classDef service fill:#185642,stroke:#124333,color:#ffffff,stroke-width:1.5px
    classDef storage fill:#dcebe0,stroke:#5b806b,color:#16352a,stroke-width:1.5px
    class chat,app,ai surface
    class worker service
    class db storage
```

## Privacy and AI

- **Owner-only access.** The bot handles tracker commands in the configured owner’s private chat. The dashboard API verifies Telegram’s signed launch data, which expires after one hour.
- **Manual logging works without AI.** Turn on text interpretation in **Settings** to send messages like “I walked for 12 minutes today.” Voice transcription is a separate option within AI logging and accepts notes up to 30 seconds and 256 KiB. Weekly coaching is separately opt-in and uses aggregate progress to add a short tip to the recap.
- **Export or delete your tracker data.** Settings offers a JSON export of your habits, goals, logs, preferences, and schedules. Confirmed deletion removes those records from the live database and invalidates older sessions. The deployment notes cover how to honor deletions when restoring D1. See the [data recovery procedure](docs/implementation-plan.md#data-recovery-procedure).

## Local development

Use Node.js 24 or later. The local environment example contains synthetic Telegram values.

```bash
npm ci
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

Open the URL printed by Wrangler to view the Mini App shell. Loading tracker data requires an owner launch from Telegram. The test suite exercises authenticated requests with synthetic Telegram data and local D1.

Run the same checks as the [Verify workflow](.github/workflows/ci.yml), including the local migration step above.

```bash
npm run check           # Type-check the Worker and web app
npm test                # Run domain and Worker integration tests
npm run deploy:preview  # Build and dry-run deployment with Wrangler
```

- [src/web/](src/web/) contains the React Mini App, built with Vite and Tailwind CSS.
- [src/worker/](src/worker/) contains the Telegram webhook, dashboard API, and scheduled jobs.
- [src/domain/](src/domain/) contains habit progress, calendar, and scheduling rules.
- [migrations/](migrations/) and [tests/](tests/) contain the D1 schema history and automated tests.

## Deployment

Provision a D1 database, configure the `DB` and `AI` bindings in [wrangler.jsonc](wrangler.jsonc), and set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, and `TELEGRAM_OWNER_ID` as Worker secrets. Point the bot webhook at `/telegram/webhook` and its Mini App menu at the deployed Worker URL. Follow the [deployment and recovery guide](docs/implementation-plan.md#7-deploy-prove-the-live-flow-and-recover-safely) for migration, rollout, and rollback steps.

The [v0.1.0 deployment record](docs/implementation-plan.md#v010-deployment) documents the hosted release and verification. The [research notes](docs/research.md) explain the platform choices and free-tier design.
