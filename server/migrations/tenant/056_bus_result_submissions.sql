-- onexd-api §3.3: durable submission retry identity and receipt replay.
-- Each submit_key retains the original response, including aliases of one version.
-- Rollback: DROP TABLE bus_result_submissions before removing material deliveries.
CREATE TABLE bus_result_submissions (
  submit_key TEXT PRIMARY KEY,
  command_id TEXT NOT NULL REFERENCES bus_commands(id),
  session_id TEXT NOT NULL REFERENCES agent_sessions(id),
  material_id TEXT NOT NULL REFERENCES materials(id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  fingerprint TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL REFERENCES material_deliveries(id),
  created_by TEXT NOT NULL REFERENCES members(user_id),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX bus_result_submissions_by_revision
  ON bus_result_submissions(command_id, session_id, revision DESC);
