ALTER TABLE owners ADD COLUMN ai_voice INTEGER NOT NULL DEFAULT 0 CHECK (ai_voice IN (0, 1));
ALTER TABLE language_jobs ADD COLUMN uses_voice INTEGER NOT NULL DEFAULT 0 CHECK (uses_voice IN (0, 1));
ALTER TABLE language_jobs ADD COLUMN voice_file_id TEXT;
