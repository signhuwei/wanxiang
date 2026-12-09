-- C-Si-Bus §1 and G1/H1: snapshot logical Space independently of physical location.
-- Rollback: restore a tenant backup from before this migration to preserve attribution history.
ALTER TABLE work_items ADD COLUMN space_id TEXT REFERENCES spaces(id);
ALTER TABLE agent_sessions ADD COLUMN space_id TEXT REFERENCES spaces(id);

UPDATE work_items SET space_id=(SELECT space_id FROM space_workspaces WHERE workspace_id=coalesce(
  work_items.workspace_id, (SELECT workspace_id FROM work_item_locations
    WHERE work_item_id=work_items.id AND released_at IS NULL))) WHERE space_id IS NULL;
UPDATE agent_sessions SET space_id=(SELECT space_id FROM space_workspaces WHERE workspace_id=agent_sessions.workspace_id)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX work_items_by_space ON work_items(space_id, updated_at DESC, id) WHERE space_id IS NOT NULL;
CREATE INDEX agent_sessions_by_space ON agent_sessions(space_id, started_at DESC, id) WHERE space_id IS NOT NULL;

-- Ingest, manual corrections and workspace backfill can all set the physical location.
CREATE TRIGGER session_space_on_insert AFTER INSERT ON agent_sessions
WHEN NEW.space_id IS NULL AND NEW.workspace_id IS NOT NULL
BEGIN
  UPDATE agent_sessions SET space_id=(SELECT space_id FROM space_workspaces WHERE workspace_id=NEW.workspace_id)
    WHERE id=NEW.id;
END;
CREATE TRIGGER session_space_on_location AFTER UPDATE OF workspace_id ON agent_sessions
WHEN NEW.space_id IS NULL AND NEW.workspace_id IS NOT NULL AND NEW.workspace_id IS NOT OLD.workspace_id
BEGIN
  UPDATE agent_sessions SET space_id=(SELECT space_id FROM space_workspaces WHERE workspace_id=NEW.workspace_id)
    WHERE id=NEW.id;
END;
