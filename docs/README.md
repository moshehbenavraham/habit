# Habit documentation

Habit is a private, single-owner habit tracker. The Telegram bot and Mini App share one Cloudflare Worker and one D1 database.

## Use Habit

- [User guide](user-guide.md) covers setup, check-ins, history, reminders, AI options, and data controls.
- [Security and privacy](security.md) explains who can access the tracker, what data it processes, and how to report a security issue.

## Develop Habit

- [Development and contributing](development.md) covers local setup, tests, and change review.
- [Architecture](architecture.md) explains the runtime, data model, calendar rules, and retry behavior.
- [API reference](api.md) covers the Mini App protocol and Telegram webhook. The [OpenAPI specification](openapi.yaml) describes their HTTP contracts.

## Operate Habit

- [Deployment](deployment.md) covers first-time setup, configuration, and releases.
- [Operations and recovery](operations.md) covers monitoring, triage, rollback, and D1 restoration.
- [Changelog](changelog.md) records released and unreleased changes.

The [implementation plan](implementation-plan.md) preserves the original acceptance criteria and deployment evidence. The [research notes](research.md) record the platform choices and free-tier experiments.
