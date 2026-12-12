ALTER TABLE agent_sessions ADD COLUMN stop_requested_at TEXT;
ALTER TABLE agent_sessions ADD COLUMN end_reason TEXT;
ALTER TABLE agent_sessions ADD COLUMN end_outcome TEXT;
ALTER TABLE agent_sessions ADD COLUMN termination_unverified_seq INTEGER;
