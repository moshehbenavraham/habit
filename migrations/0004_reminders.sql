ALTER TABLE owners ADD COLUMN delivery_enabled INTEGER NOT NULL DEFAULT 1 CHECK (delivery_enabled IN (0, 1));
ALTER TABLE owners ADD COLUMN schedule_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE schedules (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  habit_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('habit', 'weekly')),
  minute INTEGER NOT NULL CHECK (minute BETWEEN 0 AND 1439),
  weekdays INTEGER NOT NULL CHECK (weekdays BETWEEN 1 AND 127),
  timezone TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  canceled INTEGER NOT NULL DEFAULT 0 CHECK (canceled IN (0, 1)),
  snoozed_until INTEGER,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  next_due_at INTEGER NOT NULL,
  next_due_on TEXT NOT NULL,
  ready_at INTEGER GENERATED ALWAYS AS (max(next_due_at, coalesce(snoozed_until, 0))) STORED,
  UNIQUE (owner_id, id),
  FOREIGN KEY (owner_id, habit_id) REFERENCES habits(owner_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'habit' AND habit_id IS NOT NULL)
    OR (kind = 'weekly' AND habit_id IS NULL AND (weekdays & (weekdays - 1)) = 0))
) STRICT;

CREATE INDEX schedules_overdue ON schedules (owner_id, ready_at) WHERE enabled = 1 AND canceled = 0;
CREATE INDEX schedules_by_owner ON schedules (owner_id, habit_id) WHERE canceled = 0;

CREATE TABLE reminder_deliveries (
  owner_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  schedule_revision INTEGER NOT NULL,
  due_on TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  ready_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'claimed', 'sending', 'retry', 'sent', 'suppressed', 'expired', 'uncertain', 'failed', 'blocked'
  )),
  attempt_at INTEGER,
  telegram_message_id INTEGER,
  PRIMARY KEY (owner_id, schedule_id, occurrence_key),
  FOREIGN KEY (owner_id, schedule_id) REFERENCES schedules(owner_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX deliveries_ready ON reminder_deliveries (owner_id, ready_at)
WHERE state IN ('claimed', 'retry', 'sending');
