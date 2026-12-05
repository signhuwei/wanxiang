CREATE TABLE gngn_workflows (
  cave_id TEXT PRIMARY KEY REFERENCES caves(id),
  enabled_by TEXT NOT NULL REFERENCES members(user_id),
  enabled_at TEXT NOT NULL
) STRICT;

-- A prepared name/ID survives a lost response and an Edge restart. No cave,
-- membership or return hierarchy is exposed until the marker has been written.
CREATE TABLE lntn_subcave_intents (
  cave_id TEXT PRIMARY KEY,
  parent_cave_id TEXT NOT NULL,
  parent_workspace_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  parent_directory_id TEXT NOT NULL,
  child_name TEXT NOT NULL,
  child_root_hash TEXT NOT NULL,
  UNIQUE (parent_cave_id,parent_workspace_id,parent_directory_id,child_name,child_root_hash),
  FOREIGN KEY (parent_cave_id,parent_workspace_id) REFERENCES cave_workspace_bindings(cave_id,workspace_id),
  FOREIGN KEY (parent_workspace_id,device_id,user_id) REFERENCES workspaces(id,device_id,user_id)
) STRICT;

CREATE TABLE lntn_subcaves (
  cave_id TEXT PRIMARY KEY REFERENCES caves(id),
  parent_cave_id TEXT NOT NULL,
  parent_workspace_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  parent_directory_id TEXT NOT NULL,
  child_name TEXT NOT NULL,
  child_root_hash TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (cave_id <> parent_cave_id AND workspace_id <> parent_workspace_id),
  UNIQUE (parent_workspace_id,child_name),
  UNIQUE (device_id,user_id,child_root_hash),
  UNIQUE (device_id,user_id,directory_id),
  FOREIGN KEY (parent_cave_id,parent_workspace_id) REFERENCES cave_workspace_bindings(cave_id,workspace_id),
  FOREIGN KEY (cave_id,workspace_id) REFERENCES cave_workspace_bindings(cave_id,workspace_id),
  FOREIGN KEY (workspace_id,device_id,user_id) REFERENCES workspaces(id,device_id,user_id),
  FOREIGN KEY (parent_workspace_id,device_id,user_id) REFERENCES workspaces(id,device_id,user_id)
) STRICT;
CREATE INDEX lntn_subcaves_by_parent ON lntn_subcaves(parent_cave_id,cave_id);

-- An offline Edge may return a session started before a workflow was stopped.
CREATE INDEX audit_gngn_at ON audit(target,at) WHERE action IN ('gngn.enable','gngn.disable');
