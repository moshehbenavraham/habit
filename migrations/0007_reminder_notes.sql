ALTER TABLE schedules ADD COLUMN notes TEXT NOT NULL DEFAULT ''
  CHECK (length(notes) <= 16384 AND instr(notes, char(0)) = 0);
