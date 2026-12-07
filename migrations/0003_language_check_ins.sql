CREATE TABLE language_jobs (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  update_id TEXT NOT NULL,
  answer_id TEXT,
  original_at INTEGER NOT NULL,
  timezone TEXT NOT NULL,
  text TEXT,
  answer TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'working', 'clarify', 'accepted', 'finished')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  available_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  interpretation TEXT CHECK (interpretation IS NULL OR json_valid(interpretation)),
  PRIMARY KEY (owner_id, update_id),
  UNIQUE (owner_id, answer_id)
) STRICT;

CREATE INDEX language_jobs_ready ON language_jobs (owner_id, available_at)
WHERE state IN ('pending', 'working', 'accepted');

CREATE INDEX language_jobs_expiry ON language_jobs (owner_id, expires_at) WHERE state <> 'finished';
