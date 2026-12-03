ALTER TABLE member_tasks ADD COLUMN cave_id TEXT REFERENCES caves(id);
CREATE INDEX member_tasks_by_cave ON member_tasks(cave_id, updated_at DESC, id DESC) WHERE cave_id IS NOT NULL;
ALTER TABLE task_delegations ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);

CREATE TABLE cave_creation_rules (
  user_id TEXT PRIMARY KEY REFERENCES members(user_id),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision >= 1)
) STRICT;

CREATE TABLE cave_acceptance_origins (
  task_id TEXT PRIMARY KEY REFERENCES member_task_receipts(task_id),
  cave_id TEXT UNIQUE NOT NULL REFERENCES caves(id),
  rule_revision INTEGER NOT NULL CHECK (rule_revision >= 1)
) STRICT;
