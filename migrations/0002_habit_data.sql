CREATE TABLE habits (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (length(unit) BETWEEN 1 AND 24),
  active_from TEXT NOT NULL,
  archived_on TEXT CHECK (archived_on >= active_from),
  UNIQUE (owner_id, id)
) STRICT;

CREATE UNIQUE INDEX habits_active_name ON habits (owner_id, name_key) WHERE archived_on IS NULL;

CREATE TABLE habit_goals (
  owner_id TEXT NOT NULL,
  habit_id TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('day', 'week')),
  target_milli INTEGER NOT NULL CHECK (target_milli BETWEEN 1 AND 1000000000),
  weekdays INTEGER NOT NULL CHECK (weekdays BETWEEN 1 AND 127),
  PRIMARY KEY (owner_id, habit_id, effective_from),
  FOREIGN KEY (owner_id, habit_id) REFERENCES habits(owner_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE submissions (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('telegram', 'dashboard')),
  source_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('accepted', 'complete')),
  interpretation TEXT NOT NULL CHECK (json_valid(interpretation) AND json_type(interpretation) = 'array'),
  created_at INTEGER NOT NULL,
  UNIQUE (owner_id, source, source_key),
  UNIQUE (owner_id, id)
) STRICT;

CREATE TABLE habit_logs (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  habit_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  event_index INTEGER NOT NULL CHECK (event_index >= 0),
  quantity_milli INTEGER NOT NULL CHECK (quantity_milli BETWEEN 1 AND 1000000000),
  credited_on TEXT NOT NULL,
  timezone TEXT NOT NULL,
  occurred_at INTEGER,
  UNIQUE (submission_id, event_index),
  FOREIGN KEY (owner_id, habit_id) REFERENCES habits(owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, submission_id) REFERENCES submissions(owner_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX habit_logs_by_date ON habit_logs (owner_id, credited_on);
CREATE INDEX habit_logs_by_habit_date ON habit_logs (owner_id, habit_id, credited_on);
