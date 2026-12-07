---
name: ablation
description: >-
  Simplify a Habit plan or change while preserving every requested outcome and acceptance
  criterion. Use before implementing a Habit phase, feature, or fix, or when reviewing scope
  after extra dependencies, abstractions, or workarounds have accumulated.
---

# Ablation

Ablation is a counterfactual check. Imagine removing or replacing a meaningful part of the
plan or diff, then trace which required behavior or verification would fail. Repeat the check
when new evidence changes the plan or the diff starts to grow.

## Establish the outcome

- Read the request and the relevant phase and pass criteria in Habit’s
  [implementation plan](../../../docs/implementation-plan.md). Identify the requested outcome,
  constraints, and proof. Treat later phases as out of scope unless the request includes them
  or the current phase has a concrete dependency on them.
- Check the working tree and inspect the affected entry points, callers, schema, and checks
  that exist. If the phase is still a plan, identify the runnable evidence it must deliver.
  Record the outcome, affected files or planned paths, and proof in the current plan or chat.

## Simplify the plan and diff

- For each proposed change, dependency, fallback, and check, ask what fails without it and
  what evidence shows that. Keep what a requirement or traced failure needs, simplify what
  an existing path can handle, and drop what has no current purpose. Investigate uncertainties
  that could change the decision. Evaluate related parts together, including the maintenance
  cost of a dependency and its adapters or the consistency cost of splitting a write.
- Keep chat, the Mini App, and scheduled jobs in one Worker with a shared D1 database. Reuse
  the shared habit service for chat and Mini App operations. Keep manual logging and reminders
  available without Workers AI. Preserve owner verification, retry and concurrency guarantees,
  and credited local dates when touching the paths that depend on them. For scheduled delivery,
  keep work bounded and preserve suppression after completion or an uncertain Telegram send.
- Briefly state what was simplified and why. Implement within the requested scope. A plan
  review ends with the revised plan. When implementation is requested, include prerequisite
  fixes the requested workflow needs and inspect the final diff for obsolete task-owned code
  or scaffolding while preserving unrelated work.

## Verify the outcome

- Use the checks the repository provides and add focused coverage for an uncovered acceptance
  criterion or regression. Use local D1, synthetic Telegram updates, and provider doubles
  when the affected phase provides them. For changes spanning chat and the Mini App, prove
  the shared behavior through both entry points. For migrations, test both an empty database
  and an upgrade from the previous schema when applicable. For reminders, use controlled
  ticks and cover the affected retry and scheduling behavior, including daylight-saving
  transitions when local-time recurrence changes.
- Use synthetic credentials for local checks. Live Telegram sends, webhook changes, remote
  D1 migrations, and deployment require authorization for the affected environment. Claim
  live acceptance only for behavior observed during an authorized rollout.
- Check that each requested criterion has evidence and each remaining change supports the
  outcome. Report the simplifications, commands and results, and any criteria still unverified.
