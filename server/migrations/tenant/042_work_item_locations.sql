-- P2: a work item is bound to a location, not a cave (contracts/work-item.md
-- §2.4). A cave no longer owns the directory where work happens; the work item
-- records each device it was carried out on.
CREATE TABLE work_item_locations (
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  workspace_id TEXT NOT NULL,
  device_id    TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  root_hash    TEXT,
  claimed_at   TEXT NOT NULL,
  released_at  TEXT,
  evidence     TEXT NOT NULL CHECK (evidence IN ('managed_launch','native_resume','manual')),
  PRIMARY KEY (work_item_id, workspace_id, claimed_at),
  FOREIGN KEY (workspace_id, device_id, user_id) REFERENCES workspaces(id, device_id, user_id)
) STRICT;
-- One active claim per work item (contracts/work-item.md §3, atomic check-out).
CREATE UNIQUE INDEX work_item_active_claim ON work_item_locations(work_item_id) WHERE released_at IS NULL;
CREATE INDEX work_item_locations_by_workspace ON work_item_locations(workspace_id, work_item_id);

-- Old cave↔workspace bindings only prove where work happened; they are not
-- active claims. Copy them as released `manual` evidence of every work item
-- that belonged to the cave.
INSERT INTO work_item_locations (work_item_id,workspace_id,device_id,user_id,root_hash,claimed_at,released_at,evidence)
SELECT DISTINCT i.id,b.workspace_id,b.device_id,b.user_id,w.canonical_root_hash,b.created_at,b.created_at,'manual'
FROM cave_workspace_bindings b
JOIN work_items i ON i.cave_id = b.cave_id
JOIN workspaces w ON w.id=b.workspace_id AND w.device_id=b.device_id AND w.user_id=b.user_id;
