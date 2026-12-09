import assert from "node:assert/strict";
import test from "node:test";
import type { Habit } from "../src/domain/habits.ts";
import type { DeliveryResult } from "../src/worker/bot-api.ts";
import { saveHabit, startOwner, trackerData, writeSubmission } from "../src/worker/data.ts";
import {
  answerLanguage, languageConsent, processLanguage, queueLanguage, recoverLanguage,
} from "../src/worker/language-jobs.ts";
import { interpretLog, modelContent } from "../src/worker/language-model.ts";
import type { Env } from "../src/worker/index.ts";
import { saveClockPreferences } from "../src/worker/schedules.ts";
import { ownerId, testDatabase, token } from "./fixture.ts";

const now = Date.parse("2026-12-07T15:00:00Z");
const timezone = "Asia/Jerusalem";

test("recoverable AI receipts handle ambiguity, expiry, consent, and duplicate processing", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, timezone, 1, now);
  const spec = { name: "Walk", unit: "minutes", period: "day", target: 20, weekdays: 127 };
  const walk = await saveHabit(db, ownerId, "2026-12-01", spec);
  const stretch = await saveHabit(db, ownerId, "2026-12-01", { ...spec, name: "Stretch", unit: "check-ins", target: 1 });
  const messages: string[] = [];
  let providerCalls = 0;
  let deliveryOverride: DeliveryResult | undefined;
  let model = () => ({ status: "none", events: [] as unknown[] });
  const env = {
    DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token,
    AI: { run: async (_model: string, input: { messages: { content: string }[] }, options?: { signal: AbortSignal }) => {
      assert.ok(options?.signal instanceof AbortSignal);
      assert.equal(options.signal.aborted, false);
      providerCalls++;
      const dateContext = JSON.parse(input.messages[1].content);
      assert.equal(dateContext.originalDate, "2026-12-07");
      assert.equal(dateContext.yesterday, "2026-12-06");
      return { choices: [{ finish_reason: "stop", message: { content: "```json\n" + JSON.stringify(model()) + "\n```" } }] };
    } },
  } as unknown as Env;
  const deliver = async (_token: string, _chat: string, text: string): Promise<DeliveryResult> => {
    messages.push(text);
    const result = deliveryOverride ?? { status: "sent", messageId: messages.length };
    deliveryOverride = undefined;
    return result;
  };
  const queue = (id: string, text: string) => queueLanguage(db, ownerId, id, text, timezone, now, now);
  const process = (id: string, time = now) => processLanguage(env, ownerId, id, time, deliver);
  const row = (id: string) => db.prepare(
    "SELECT state, text, answer, interpretation, available_at FROM language_jobs WHERE owner_id = ? AND update_id = ?",
  ).bind(ownerId, id).first<{ state: string; text: string | null; answer: string | null; interpretation: string | null; available_at: number }>();
  const event = (habitId: string, quantity: number, unit: string, date: string, evidence: string) =>
    ({ habitId, quantity, unit, date, evidence });

  assert.equal(await queue("1", "walked 20 minutes"), false);
  await process("1");
  assert.equal(providerCalls, 0);
  await languageConsent(db, ownerId, true);

  model = () => ({ status: "events", events: [
    event(walk, 20, "minutes", "2026-12-06", "walked 20 minutes"),
    event(stretch, 1, "check-ins", "2026-12-06", "stretched yesterday"),
  ] });
  assert.equal(await queue("2", "I walked 20 minutes and stretched yesterday"), true);
  assert.equal(await queue("2", "redelivered"), false);
  await Promise.all([process("2"), process("2")]);
  assert.equal(providerCalls, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^✅ Logged 2 habit entries/);
  assert.match(messages[0], /🏆 Walk complete for 2026-12-06/);
  assert.match(messages[0], /🏆 Stretch complete for 2026-12-06/);
  assert.match(messages[0], /🎉 You did it! You completed every habit scheduled for 2026-12-06/);
  assert.equal((await row("2"))?.text, null);
  const saved = await trackerData(db, ownerId);
  assert.equal(saved.logs.length, 2);
  assert.ok(saved.logs.every(({ credited_on }) => credited_on === "2026-12-06"));

  model = () => ({ status: "events", events: [event(walk, 2, "minutes", "2026-12-07", "Walked 2")] });
  await queue("3", "Walked 2");
  await process("3");
  assert.equal((await row("3"))?.state, "clarify");
  assert.match(messages.at(-1)!, /amount for Walk.*\/clarify 3/s);
  assert.equal(await answerLanguage(db, ownerId, "3", "4", "two minutes", now), true);
  assert.equal(await answerLanguage(db, ownerId, "3", "4", "two minutes", now), false);
  model = () => ({ status: "events", events: [event(walk, 2, "minutes", "2026-12-07", "two minutes")] });
  await process("3");
  assert.equal((await row("3"))?.answer, null);
  assert.equal((await trackerData(db, ownerId)).logs.length, 3);

  model = () => ({ status: "events", events: [event(stretch, 1, "check-ins", "2026-12-07", "stretch")] });
  await queue("5", "I didn’t stretch");
  await process("5");
  assert.equal((await row("5"))?.state, "clarify");
  assert.equal((await trackerData(db, ownerId)).logs.length, 3);

  model = () => { throw Error("quota"); };
  await queue("6", "Walked 4 minutes");
  await process("6");
  assert.equal((await row("6"))?.state, "pending");
  assert.equal((await row("6"))?.available_at, now + 60_000);
  await process("6", now + 60_000);
  assert.equal((await row("6"))?.text, null);
  assert.match(messages.at(-1)!, /temporarily unavailable.*manually/);

  await queue("7", "Walked 5 minutes");
  await db.prepare(`
    UPDATE language_jobs SET state = 'accepted', text = NULL, interpretation = ?
    WHERE owner_id = ? AND update_id = '7'
  `).bind(JSON.stringify([{ habitId: walk, quantityMilli: 5000, timezone, date: "2026-12-07", occurredAt: now }]), ownerId).run();
  const beforeRecovery = providerCalls;
  await Promise.all([process("7"), process("7")]);
  assert.equal(providerCalls, beforeRecovery);
  assert.equal((await trackerData(db, ownerId)).logs.length, 4);
  assert.equal((await row("7"))?.interpretation, null);
  assert.match(messages.at(-1)!, /^✅ Logged 5 minutes for Walk/);
  assert.doesNotMatch(messages.at(-1)!, /🏆|🎉/u);

  // An accepted job from before atomic completion may already have a saved submission.
  await queue("12", "Walked 1 minute");
  const priorEvents = [{ habitId: walk, quantityMilli: 1000, timezone, date: "2026-12-07", occurredAt: now }];
  await db.prepare(`
    UPDATE language_jobs SET state = 'accepted', text = NULL, interpretation = ?
    WHERE owner_id = ? AND update_id = '12'
  `).bind(JSON.stringify(priorEvents), ownerId).run();
  await writeSubmission(db, ownerId, "telegram", "12", priorEvents, now);
  const beforeLegacyConfirmation = messages.length;
  await Promise.all([process("12"), process("12")]);
  assert.equal(messages.length, beforeLegacyConfirmation + 1);
  assert.match(messages.at(-1)!, /^✅ Logged 1 minutes for Walk/);
  assert.equal((await trackerData(db, ownerId)).logs.length, 5);
  assert.equal((await row("12"))?.state, "finished");

  await queue("9", "expired raw text");
  await recoverLanguage(env, now + 31 * 60_000);
  assert.equal((await row("9"))?.text, null);

  await queue("8", "private temporary chat");
  await languageConsent(db, ownerId, false);
  assert.equal((await row("8"))?.text, null);
  await process("8");
  assert.equal(providerCalls, beforeRecovery);
  await assert.rejects(writeSubmission(db, ownerId, "telegram", "without-consent", [
    { habitId: walk, quantityMilli: 1000, timezone, date: "2026-12-07", occurredAt: now },
  ], now, true), /no longer authorized/);

  await languageConsent(db, ownerId, true);
  model = () => ({ status: "clarify", events: [], question: "How many minutes?" });
  deliveryOverride = { status: "limited", retryAfter: 90 };
  await queue("10", "I walked");
  await process("10");
  const expectedMessage = messages.at(-1);
  const retryAt = (await row("10"))!.available_at;
  assert.ok(retryAt >= now + 90_000 && retryAt < now + 100_000);
  const callsBeforeRetry = providerCalls;
  const deliveriesBeforeRetry = messages.length;
  await recoverLanguage(env, retryAt - 1, deliver);
  assert.equal(messages.length, deliveriesBeforeRetry);
  await Promise.all([recoverLanguage(env, retryAt, deliver), recoverLanguage(env, retryAt, deliver)]);
  assert.equal(messages.length, deliveriesBeforeRetry + 1);
  assert.equal(messages.at(-1), expectedMessage);
  assert.equal(providerCalls, callsBeforeRetry);
  assert.equal((await row("10"))?.interpretation, null);

  deliveryOverride = { status: "uncertain" };
  await queue("11", "I walked again");
  await process("11");
  await recoverLanguage(env, retryAt, deliver);
  assert.equal(messages.length, deliveriesBeforeRetry + 2);
  assert.equal((await row("11"))?.interpretation, null);
});

test("model validation matches words and digits to the amount and rejects unstated backdates", async () => {
  const habit = { id: "walk", name: "Walk", unit: "minutes", active_from: "2026-12-01", archived_on: null, activities: [] };
  const candidate = { habitId: habit.id, quantity: 25.5, unit: habit.unit, date: "2026-12-07",
    evidence: "walked twenty-five point five minutes" };
  const interpret = (text: string, event: typeof candidate, answer: string | null = null) => interpretLog({
    run: async () => ({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ status: "events", events: [event] }) } }],
    }),
  } as unknown as Ai, { text, answer, original_at: now, timezone }, [habit], now);

  assert.equal((await interpret(candidate.evidence, candidate)).status, "events");
  assert.equal((await interpret(candidate.evidence, { ...candidate, quantity: 15 })).status, "clarify");
  assert.equal((await interpret("walked 20 minutes", { ...candidate, evidence: "walked 20 minutes", quantity: 30 })).status,
    "clarify");
  assert.equal((await interpret(candidate.evidence, { ...candidate, date: "2026-12-06" })).status, "clarify");
  assert.equal((await interpret(candidate.evidence + " yesterday", { ...candidate, date: "2026-12-06" })).status, "events");
  for (const [phrase, amount] of [
    ["one and a half minutes", 1.5], [".5 minutes", 0.5], ["half a minute", 0.5],
    ["one half minute", 0.5], ["one and a quarter minutes", 1.25], ["three quarters of a minute", 0.75],
    ["1/2 minute", 0.5], ["1 1/2 minutes", 1.5], ["1 and a half minutes", 1.5], ["1½ minutes", 1.5],
  ] as const) {
    const evidence = `walked ${phrase}`;
    const spoken = { ...candidate, quantity: amount, evidence };
    assert.equal((await interpret(evidence, spoken)).status, "events", phrase);
    assert.equal((await interpret(evidence, { ...spoken, quantity: 1 })).status, "clarify", phrase);
  }
  assert.equal((await interpret("I walked", { ...candidate, evidence: "a half minute", quantity: 0.5 },
    "a half minute")).status, "events");
  for (const phrase of ["walked -1/2 minute", "walked minus a half minute", "walked 1/0 minute"]) {
    assert.equal((await interpret(phrase, { ...candidate, evidence: phrase, quantity: 0.5 })).status, "clarify");
  }
  assert.throws(() => modelContent({ choices: [] }), /model_output/);
  assert.throws(() => modelContent({ choices: [{ finish_reason: "length", message: { content: "{}" } }] }), /model_output/);
  assert.equal(modelContent({ choices: [{ finish_reason: "stop", message: { content: "```json {}```" } }] }), "{}");
});

test("explicit month dates are accepted without treating the date as an amount", async () => {
  const habit = { id: "walk", name: "Walk", unit: "minutes", active_from: "2025-01-01", archived_on: null, activities: [] };
  const interpret = (text: string, date: string, quantity: number, answer: string | null = null, originalAt = now) =>
    interpretLog({ run: async () => ({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        status: "events", events: [{ habitId: habit.id, quantity, unit: habit.unit, date, evidence: text }],
      }) } }],
    }) } as unknown as Ai, { text, answer, original_at: originalAt, timezone }, [habit], originalAt);
  assert.equal((await interpret("walked 20 minutes on December 6", "2026-12-06", 20)).status, "events");
  assert.equal((await interpret("walked 20 minutes on 6 December 2026", "2026-12-06", 20)).status, "events");
  assert.equal((await interpret("walked 20 minutes", "2026-12-06", 20, "December 6")).status, "events");
  assert.equal((await interpret("walked 20 minutes on December 30", "2025-12-30", 20,
    null, Date.parse("2026-01-02T12:00:00Z"))).status, "events");
  assert.equal((await interpret("walked minutes on December 6", "2026-12-06", 6)).status, "clarify");
  assert.equal((await interpret("walked 20 minutes on December 6", "2026-12-05", 20)).status, "clarify");
});

test("a clarification applies to the only incomplete event in a multi-event check-in", async () => {
  const base = { active_from: "2026-12-01", archived_on: null, activities: [] };
  const habits = [
    { ...base, id: "walk", name: "Walk", unit: "minutes" },
    { ...base, id: "stretch", name: "Stretch", unit: "check-ins" },
    { ...base, id: "run", name: "Run", unit: "minutes" },
  ];
  const interpret = (text: string, answer: string, candidates: [string, number, string, string][]) =>
    interpretLog({ run: async () => ({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        status: "events", events: candidates.map(([habitId, quantity, unit, evidence]) =>
          ({ habitId, quantity, unit, evidence, date: "2026-12-07" })),
      }) } }],
    }) } as unknown as Ai, { text, answer, original_at: now, timezone }, habits, now);
  const result = await interpret("walked 20 and stretched", "minutes",
    [["walk", 20, "minutes", "walked 20"], ["stretch", 1, "check-ins", "stretched"]]);
  assert.equal(result.status, "events");
  if (result.status === "events") assert.deepEqual(result.events.map((event) => event.quantityMilli), [20_000, 1000]);
  assert.equal((await interpret("walked 20 and ran 5", "minutes",
    [["walk", 20, "minutes", "walked 20"], ["run", 5, "minutes", "ran 5"]])).status, "clarify");
});

test("a repeated AI candidate needs separate evidence for each check-in", async () => {
  const habit = { id: "walk", name: "Walk", unit: "minutes", active_from: "2026-12-01", archived_on: null, activities: [] };
  const evidence = "walked 20 minutes";
  const candidate = { habitId: habit.id, quantity: 20, unit: habit.unit, date: "2026-12-07", evidence };
  let candidates = [candidate, candidate];
  const ai = { run: async () => ({
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
      status: "events", events: candidates,
    }) } }],
  }) } as unknown as Ai;
  const interpret = (text: string, answer: string | null = null) =>
    interpretLog(ai, { text, answer, original_at: now, timezone }, [habit], now);

  assert.equal((await interpret(evidence)).status, "clarify");
  assert.equal((await interpret(evidence, evidence)).status, "clarify");
  const repeated = await interpret(evidence + ", then " + evidence);
  assert.equal(repeated.status, "events");
  if (repeated.status === "events") assert.deepEqual(repeated.events.map((event) => event.quantityMilli), [20_000, 20_000]);

  const shorter = "20 minutes";
  candidates = [{ ...candidate, evidence: shorter }, candidate];
  assert.equal((await interpret(evidence)).status, "clarify");
  assert.equal((await interpret(evidence, shorter)).status, "clarify");
  const separate = await interpret(evidence + ", then another " + shorter);
  assert.equal(separate.status, "events");
  if (separate.status === "events") assert.deepEqual(separate.events.map((event) => event.quantityMilli), [20_000, 20_000]);
});


test("AI evidence identifies every credited habit, including habits sharing an amount", async () => {
  const habit = { unit: "minutes", active_from: "2026-12-01", archived_on: null, activities: [] };
  const habits = [{ ...habit, id: "walk", name: "Walk" }, { ...habit, id: "read", name: "Read" }];
  const interpret = (text: string, candidates: [string, string][]) => interpretLog({
    run: async () => ({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
      status: "events", events: candidates.map(([habitId, evidence]) =>
        ({ habitId, evidence, quantity: 20, unit: habit.unit, date: "2026-12-07" })),
    }) } }] }),
  } as unknown as Ai, { text, answer: null, original_at: now, timezone }, habits, now);

  const walking = "I walked twenty minutes";
  assert.equal((await interpret(walking, [["read", walking]])).status, "clarify");
  assert.equal((await interpret("I walked five minutes and swam twenty minutes",
    [["walk", "swam twenty minutes"]])).status, "clarify");
  const shared = "I walked and read for twenty minutes each";
  const result = await interpret(shared, [["walk", shared], ["read", shared]]);
  assert.equal(result.status, "events");
  if (result.status === "events") {
    assert.deepEqual(result.events.map(({ habitId, quantityMilli }) => [habitId, quantityMilli]),
      [["walk", 20_000], ["read", 20_000]]);
  }
});


test("AI check-in evidence accepts common irregular past-tense habit names", async () => {
  const examples = [
    ["Drink water", "I drank water, 2 liters", "liters", 2],
    ["Eat breakfast", "I ate breakfast", "check-ins", 1],
    ["Sleep", "I slept for eight hours", "hours", 8],
    ["Take vitamins", "I took vitamins", "check-ins", 1],
    ["Write journal", "I wrote journal entries, 2 pages", "pages", 2],
    ["Wake up", "I woke up", "check-ins", 1],
  ] as const;
  const results = await Promise.all(examples.map(async ([name, text, unit, quantity]) => {
    const habit = { id: name, name, unit, active_from: "2026-12-01", archived_on: null, activities: [] };
    return interpretLog({
      run: async () => ({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        status: "events", events: [{ habitId: habit.id, unit, quantity, date: "2026-12-07", evidence: text }],
      }) } }] }),
    } as unknown as Ai, { text, answer: null, original_at: now, timezone }, [habit], now);
  }));
  assert.deepEqual(results.map((result) => result.status), examples.map(() => "events"));
  assert.deepEqual(results.flatMap((result) => result.status === "events"
    ? result.events.map(({ habitId, quantityMilli }) => [habitId, quantityMilli]) : []),
  examples.map(([name, , , quantity]) => [name, quantity * 1000]));
});

test("AI check-ins only use a shortened habit name when the activity is unique", async () => {
  const base = { unit: "minutes", active_from: "2026-12-01", archived_on: null, activities: [] };
  const daily = { ...base, id: "daily", name: "Daily Walk" };
  const weekly = { ...base, id: "weekly", name: "Weekly Walk" };
  const evening = { ...base, id: "evening", name: "Evening Walk" };
  const reading = { ...base, id: "read", name: "Read" };
  const interpret = (text: string, habitId: string, habits: Habit[], quantity = 5) =>
    interpretLog({ run: async () => ({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        status: "events", events: [{ habitId, quantity, unit: "minutes", date: "2026-12-07", evidence: text }],
      }) } }],
    }) } as unknown as Ai, { text, answer: null, original_at: now, timezone }, habits, now);

  const walk = "I took a five minute walk.";
  assert.equal((await interpret(walk, daily.id, [daily, reading])).status, "events");
  assert.equal((await interpret(walk, daily.id, [daily, weekly])).status, "clarify");
  assert.equal((await interpret(walk, daily.id, [daily, evening])).status, "clarify");
  assert.equal((await interpret("I went walking for five minutes.", daily.id,
    [{ ...daily, name: "Daily Walking" }, weekly])).status, "clarify");
  assert.equal((await interpret("I went walking for five minutes.", daily.id,
    [{ ...daily, name: "Daily Walking" }, { ...weekly, name: "Evening Walks" }])).status, "clarify");
  assert.equal((await interpret(walk, daily.id, [daily, { ...weekly, active_from: "2026-12-08" }])).status, "events");
  assert.equal((await interpret("I did my daily walk for 5 minutes.", daily.id, [daily, weekly])).status, "events");
  assert.equal((await interpret("I read for five minutes.", daily.id, [daily, reading])).status, "clarify");
  assert.equal((await interpret("I took a 5-minute walk.", daily.id, [daily, reading], 10)).status, "clarify");
  for (const amount of ["5-10", "5-to-10", "5-minute-to-10", "5-and-10", "5-minute-through-10", "5–10", "5—10"]) {
    const text = "I took a " + amount + "-minute walk.";
    for (const endpoint of [5, 10]) {
      assert.equal((await interpret(text, daily.id, [daily], endpoint)).status, "clarify", text);
    }
  }
  assert.equal((await interpret("I took a 5-plus-minute walk.", daily.id, [daily])).status, "clarify");

  const mixedUnits = "I took a 5-kilometer walk in 40 minutes.";
  assert.equal((await interpret(mixedUnits, daily.id, [daily], 5)).status, "clarify");
  assert.equal((await interpret(mixedUnits, daily.id, [daily], 40)).status, "events");
  assert.equal((await interpret("I took a 5-MIN walk.", daily.id, [daily])).status, "events");
});

test("an explicit one-word habit title takes priority over a different habit's alias", async () => {
  const base = { unit: "minutes", active_from: "2026-12-01", archived_on: null };
  const outdoors = { ...base, id: "outside", name: "Outdoors", activities: [] };
  const cardio = { ...base, id: "cardio", name: "Cardio", activities: ["walk"] };
  const walk = { ...base, id: "walk", name: "Walk", activities: [] };
  const interpret = (text: string, activity: string, habits = [outdoors, cardio]) =>
    interpretLog({ run: async () => ({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        status: "events", events: [{ habitId: null, quantity: 5, unit: "minutes", date: "2026-12-07",
          evidence: text, activity }],
      }) } }],
    }) } as unknown as Ai, { text, answer: null, original_at: now, timezone }, habits, now);

  for (const text of ["For Outdoors, I walked for 5 minutes.", "Outdoors: I walked for 5 minutes."]) {
    const result = await interpret(text, "walked");
    assert.equal(result.status, "events");
    if (result.status === "events") assert.equal(result.events[0].habitId, outdoors.id);
  }
  const overlongKey = "ﬃ".repeat(30);
  const unsavable = await interpret("I did " + overlongKey + " for 5 minutes.", overlongKey, [outdoors]);
  assert.equal(unsavable.status, "clarify");
  if (unsavable.status === "clarify") assert.equal(unsavable.choice?.activity, null);

  const ambiguous = await interpret("I took a 5-minute walk.", "walk", [walk, cardio]);
  assert.equal(ambiguous.status, "clarify");
  if (ambiguous.status === "clarify") assert.deepEqual(ambiguous.choice?.habitIds, [walk.id, cardio.id]);

  for (const text of ["I will walk for 5 minutes.", "I’ll walk for 5 minutes tomorrow.", "Going to walk for 5 minutes."]) {
    for (const habits of [[cardio], [outdoors]]) {
      const future = await interpret(text, "walk", habits);
      assert.equal(future.status, "clarify");
      if (future.status === "clarify") assert.equal(future.choice, undefined);
    }
  }
});
