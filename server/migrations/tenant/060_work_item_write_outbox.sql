-- P2 work-item write cutover: tenant-local mode and durable post-commit work.
-- Legacy remains the default so the old member-task surface can be rolled back.
CREATE TABLE work_item_write_mode (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('legacy', 'v2')),
  updated_at TEXT NOT NULL,
  updated_by TEXT
) STRICT;
INSERT INTO work_item_write_mode(id, mode, updated_at) VALUES (1, 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ','now'));

CREATE TABLE work_item_outbox (
  command_id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  lease_until TEXT,
  last_error TEXT
) STRICT;
CREATE INDEX work_item_outbox_pending ON work_item_outbox(state, next_attempt_at, created_at);
CREATE INDEX work_item_outbox_by_item ON work_item_outbox(work_item_id, created_at);
