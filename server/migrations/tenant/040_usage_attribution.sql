-- P1: usage carries its own attribution (contracts/work-item.md §2.6).
--
-- workspace_id is mandatory at write time. It is not NOT NULL in the schema
-- because rows written before this migration may no longer be attributable;
-- deleting a billing row to satisfy a constraint would be worse than keeping
-- it honest with NULL. The writers refuse new rows instead.
ALTER TABLE usage ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);

-- work_items arrives in P2. SQLite rejects a REFERENCES clause naming a table
-- that does not exist yet, so this column carries no foreign key until P2
-- creates the table and rebuilds usage with it. It is only ever written from a
-- work item's launch receipt, so no other value can appear meanwhile.
ALTER TABLE usage ADD COLUMN work_item_id TEXT;

ALTER TABLE usage ADD COLUMN cave_id TEXT REFERENCES caves(id);

-- Backfill what the session binding can still prove.
UPDATE usage SET workspace_id = (SELECT s.workspace_id FROM agent_sessions s
  WHERE s.id = usage.session_id AND s.device_id = usage.device_id)
  WHERE workspace_id IS NULL;

CREATE INDEX usage_by_workspace ON usage(workspace_id, at);
