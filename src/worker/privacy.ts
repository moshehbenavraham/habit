import type { Owner } from "../domain/habits.ts";
import { AFTER_DELETION, InputError, trackerData } from "./data.ts";

export async function exportOwnerData(db: D1Database, owner: Owner, now: number) {
  const [data, { results: schedules }] = await Promise.all([
    trackerData(db, owner.id),
    db.prepare(`
      SELECT id, habit_id, kind, minute, weekdays, timezone, enabled, canceled, revision,
        next_due_at, next_due_on, snoozed_until
      FROM schedules WHERE owner_id = ? ORDER BY id
    `).bind(owner.id).all(),
  ]);
  return {
    version: 1,
    exportedAt: new Date(now).toISOString(),
    quantityScale: 1000,
    preferences: {
      timezone: owner.timezone, weekStartsOn: owner.week_starts_on,
      aiLogging: owner.ai_logging === 1, aiVoice: owner.ai_voice === 1,
      aiCoaching: owner.ai_coaching === 1, deliveryEnabled: owner.delivery_enabled === 1,
    },
    ...data,
    schedules,
  };
}

export async function deleteOwnerData(
  db: D1Database, ownerId: string, confirmation: unknown, now: number, issuedAt: number,
) {
  if (confirmation !== "DELETE") throw new InputError("Type DELETE to confirm deletion.");
  const [result] = await db.batch([
    db.prepare(`DELETE FROM owners WHERE id = ? AND ${AFTER_DELETION}`).bind(ownerId, issuedAt),
    db.prepare(`
      INSERT INTO deletion_checkpoint (id, deleted_at) SELECT 1, ? WHERE changes() = 1
      ON CONFLICT (id) DO UPDATE SET deleted_at = max(deletion_checkpoint.deleted_at, excluded.deleted_at)
    `).bind(now),
  ]);
  return result.meta.changes === 1;
}
