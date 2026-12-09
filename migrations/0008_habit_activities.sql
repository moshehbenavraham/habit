ALTER TABLE habits ADD COLUMN activities TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(activities) AND json_type(activities) = 'array' AND json_array_length(activities) <= 8);
