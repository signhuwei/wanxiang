-- Tenant-local identity is independent of any path and of the Agent that reported it.
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  user_id TEXT NOT NULL REFERENCES members(user_id),
  display_name TEXT,
  canonical_root_hash TEXT,
  UNIQUE(id, device_id, user_id)
) STRICT;

CREATE TABLE workspace_locations (
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  root_hash TEXT NOT NULL CHECK(length(root_hash)=64 AND root_hash NOT GLOB '*[^0-9a-f]*'),
  workspace_id TEXT NOT NULL,
  PRIMARY KEY(device_id, user_id, root_hash),
  FOREIGN KEY(workspace_id, device_id, user_id) REFERENCES workspaces(id, device_id, user_id)
) STRICT;

CREATE INDEX workspace_locations_by_id ON workspace_locations(workspace_id, root_hash);

ALTER TABLE agent_sessions ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
ALTER TABLE agent_sessions ADD COLUMN workspace_source TEXT;
ALTER TABLE agent_sessions ADD COLUMN workspace_legacy_hash TEXT;
CREATE INDEX sessions_pending_workspace ON agent_sessions(device_id,user_id,workspace_legacy_hash)
  WHERE workspace_id IS NULL AND workspace_legacy_hash IS NOT NULL;
CREATE INDEX agent_sessions_by_workspace ON agent_sessions(workspace_id, started_at DESC, id);
