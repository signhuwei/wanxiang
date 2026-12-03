CREATE TABLE member_tasks (
  id TEXT PRIMARY KEY,
  issuer_id TEXT NOT NULL REFERENCES members(user_id),
  assignee_id TEXT NOT NULL REFERENCES members(user_id) CHECK (assignee_id <> issuer_id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('assigned', 'working', 'submitted', 'accepted')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  delivery_version INTEGER NOT NULL DEFAULT 0 CHECK (delivery_version >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX member_tasks_inbox ON member_tasks (assignee_id, updated_at DESC, id DESC);
CREATE INDEX member_tasks_sent ON member_tasks (issuer_id, updated_at DESC, id DESC);

CREATE TABLE member_task_deliveries (
  task_id TEXT NOT NULL REFERENCES member_tasks(id),
  version INTEGER NOT NULL CHECK (version > 0),
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  created_at TEXT NOT NULL,
  return_reason TEXT,
  PRIMARY KEY (task_id, version)
) STRICT;

CREATE TABLE member_task_receipts (
  task_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  accepted_by TEXT NOT NULL REFERENCES members(user_id),
  accepted_at TEXT NOT NULL,
  FOREIGN KEY (task_id, version) REFERENCES member_task_deliveries(task_id, version)
) STRICT;
