import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { URL } from "node:url";
import { Miniflare } from "miniflare";
import { localDate, weekStart } from "../src/domain/calendar.ts";
import { currentStreak, progressOn, weekReport } from "../src/domain/habits.ts";
import {
  archiveHabit, correctLog, InputError, readOwner, saveHabit, savePreferences, startOwner, trackerData,
  validateLog, writeSubmission,
} from "../src/worker/data.ts";

const timezone = "Asia/Jerusalem";
const friday = "2026-12-04";
const monday = "2026-12-07";
const ownerId = "4503599627370001";

test("D1 schema upgrades with data and accepts a two-habit receipt exactly once", async (t) => {
  const runtime = new Miniflare({
    workers: [{ config: {
      name: "habit-tests",
      compatibilityDate: "2026-12-03",
      manifest: {
        mainModule: "index.js",
        modules: { "index.js": { type: "esm", contents: "export default {}" } },
      },
      env: { DB: { type: "d1", id: "habit-tests" } },
    } }],
  });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB") as unknown as D1Database;

  for (const filename of ["0001_owner.sql", "0002_habit_data.sql"]) {
    const sql = await readFile(new URL(`../migrations/${filename}`, import.meta.url), "utf8");
    await db.batch(sql.split(";").filter((statement) => statement.trim()).map((statement) => db.prepare(statement)));
    if (filename === "0001_owner.sql") {
      await startOwner(db, ownerId, ownerId);
      await savePreferences(db, ownerId, timezone, 1);
    }
  }
  assert.equal((await readOwner(db, ownerId))?.timezone, timezone);
  assert.equal((await readOwner(db, ownerId))?.chat_id, ownerId);

  const input = { name: "Walk", unit: "minutes", period: "day", target: 20, weekdays: 62 };
  const walk = await saveHabit(db, ownerId, friday, input);
  const stretch = await saveHabit(db, ownerId, friday, { ...input, name: "Stretch", target: 5 });
  const data = await trackerData(db, ownerId);
  const event = (habitId: string, quantity: number, date = friday) =>
    validateLog(data.habits, { habitId, quantity, date, timezone, occurredAt: null }, monday);
  const events = [event(walk, 20), event(stretch, 5)];
  const now = Date.parse("2026-12-07T13:00:00Z");

  const accepted = await Promise.all(Array.from({ length: 5 }, () =>
    writeSubmission(db, ownerId, "telegram", "18", events, now)));
  assert.equal(accepted.filter(Boolean).length, 1);
  const saved = await trackerData(db, ownerId);
  assert.equal(saved.logs.length, 2);
  assert.ok(progressOn(saved, friday, 1).every((row) => row.complete));

  for (const invalid of [
    { date: "2026-13-99" }, { timezone: "Not/AZone" }, { quantityMilli: 0 }, { occurredAt: 1.5 },
  ]) {
    await assert.rejects(writeSubmission(db, ownerId, "telegram", "19", [
      event(walk, 20, monday), { ...event(stretch, 5, monday), ...invalid },
    ], now), InputError);
  }
  assert.equal((await trackerData(db, ownerId)).logs.length, 2);
  assert.equal(await db.prepare("SELECT 1 FROM submissions WHERE source_key = '19'").first(), null);

  await db.prepare(`
    CREATE TRIGGER reject_second_log BEFORE INSERT ON habit_logs
    WHEN NEW.event_index = 1 BEGIN SELECT RAISE(ABORT, 'test insert failure'); END
  `).run();
  await assert.rejects(writeSubmission(db, ownerId, "telegram", "19", events, now), /test insert failure/);
  await db.prepare("DROP TRIGGER reject_second_log").run();
  assert.equal((await trackerData(db, ownerId)).logs.length, 2);
  assert.equal(await db.prepare("SELECT 1 FROM submissions WHERE source_key = '19'").first(), null);

  const walkHabit = saved.habits.find((habit) => habit.id === walk)!;
  assert.equal(currentStreak(saved, walkHabit, monday, 1), 1);
  await writeSubmission(db, ownerId, "dashboard", "intentional-first", [event(walk, 12, monday)], now);
  await writeSubmission(db, ownerId, "dashboard", "intentional-second", [event(walk, 8, monday)], now);
  const completed = await trackerData(db, ownerId);
  assert.equal(currentStreak(completed, walkHabit, monday, 1), 2);
  assert.equal(progressOn(completed, monday, 1).find((row) => row.habit.id === walk)?.total, 20_000);

  await saveHabit(db, ownerId, monday, { ...input, target: 30 }, walk);
  const retargeted = await trackerData(db, ownerId);
  assert.equal(progressOn(retargeted, friday, 1).find((row) => row.habit.id === walk)?.goal.target_milli, 20_000);
  assert.equal(progressOn(retargeted, monday, 1).find((row) => row.habit.id === walk)?.goal.target_milli, 30_000);

  const fridayWalk = saved.logs.find((log) => log.habit_id === walk)!;
  await correctLog(db, ownerId, fridayWalk.id, 12, friday, monday);
  await archiveHabit(db, ownerId, walk, monday);
  await assert.rejects(correctLog(db, ownerId, fridayWalk.id, 12, monday, monday), /when the habit was active/);
  const mondayWalk = completed.logs.find((log) => log.habit_id === walk && log.credited_on === monday)!;
  await correctLog(db, ownerId, mondayWalk.id, 10, monday, monday);
  await assert.rejects(correctLog(db, "2", mondayWalk.id, 15, monday, monday), /unavailable/);
  await assert.rejects(writeSubmission(db, ownerId, "dashboard", "after-archive", [event(walk, 1, monday)], now),
    /no longer available/);

  const archived = await trackerData(db, ownerId);
  assert.ok(archived.habits.some((habit) => habit.id === walk && habit.archived_on === monday));
  assert.equal(archived.logs.length, 4);
  assert.equal(archived.logs.find((log) => log.id === mondayWalk.id)?.quantity_milli, 10_000);
  assert.equal(progressOn(archived, friday, 1).find((row) => row.habit.id === walk)?.total, 12_000);
  assert.equal(progressOn(archived, monday, 1).some((row) => row.habit.id === walk), false);
  const day = weekReport(archived, friday, monday, 1).find((day) => day.date === friday);
  assert.deepEqual(day, { date: friday, completed: 1, partial: 1, missed: 0, scheduled: 2 });
  assert.equal((await trackerData(db, "2")).logs.length, 0);
});

test("Jerusalem dates across spring and autumn changes and the configured week start", () => {
  for (const [timestamp, expected] of [
    ["2026-03-26T21:59:59Z", "2026-03-26"],
    ["2026-03-26T22:00:00Z", "2026-03-27"],
    ["2026-03-27T21:00:00Z", "2026-03-28"],
    ["2026-10-24T20:59:59Z", "2026-10-24"],
    ["2026-10-24T21:00:00Z", "2026-10-25"],
    ["2026-10-25T22:00:00Z", "2026-10-26"],
  ]) {
    assert.equal(localDate(Date.parse(timestamp), timezone), expected);
  }
  assert.equal(weekStart("2026-12-06", 0), "2026-12-06");
  assert.equal(weekStart("2026-12-06", 1), "2026-11-30");
});
