CREATE TABLE owners (
  id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT,
  timezone TEXT,
  week_starts_on INTEGER NOT NULL DEFAULT 1 CHECK (week_starts_on IN (0, 1)),
  ai_logging INTEGER NOT NULL DEFAULT 0 CHECK (ai_logging IN (0, 1)),
  ai_coaching INTEGER NOT NULL DEFAULT 0 CHECK (ai_coaching IN (0, 1))
) STRICT;
