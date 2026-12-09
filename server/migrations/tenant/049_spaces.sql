-- P1 C-Si-Bus: logical spaces and their physical locations (csi-bus-v0 §2).
-- space_id is the stable cross-device project identity; workspace_id is the
-- execution site. A workspace belongs to exactly one space; a space can have
-- multiple workspaces.
--
-- Rollback: drop tables and restore from matching tenant backup.
CREATE TABLE spaces (
  id TEXT PRIMARY KEY,                   -- spc_
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES members(user_id),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX spaces_by_owner ON spaces(owner_id, created_at DESC);

CREATE TABLE space_workspaces (
  space_id TEXT NOT NULL REFERENCES spaces(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  bound_at TEXT NOT NULL,
  PRIMARY KEY (space_id, workspace_id),
  UNIQUE (workspace_id)
) STRICT;
