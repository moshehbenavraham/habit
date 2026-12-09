ALTER TABLE language_jobs ADD COLUMN choice TEXT
  CHECK (choice IS NULL OR (json_valid(choice) AND json_type(choice) = 'object'));
