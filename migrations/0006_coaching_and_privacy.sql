CREATE TABLE weekly_coaching (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  report_version TEXT NOT NULL,
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  PRIMARY KEY (owner_id, week_start, report_version)
) STRICT;

CREATE TABLE deletion_checkpoint (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  deleted_at INTEGER NOT NULL
) STRICT;
