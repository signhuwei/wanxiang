CREATE TABLE caves (
  id TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL REFERENCES members(user_id),
  title TEXT NOT NULL,
  template TEXT NOT NULL CHECK (template IN ('discussion','personal','review')),
  template_version INTEGER NOT NULL CHECK (template_version > 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source_session_id TEXT REFERENCES agent_sessions(id),
  source_seq INTEGER CHECK (source_seq > 0),
  excerpt TEXT,
  create_key_hash TEXT,
  create_fingerprint TEXT,
  CHECK ((source_session_id IS NULL) = (source_seq IS NULL) AND
         (source_session_id IS NULL) = (excerpt IS NULL)),
  CHECK ((create_key_hash IS NULL) = (create_fingerprint IS NULL)),
  UNIQUE (creator_id, create_key_hash)
) STRICT;

CREATE TABLE cave_members (
  cave_id TEXT NOT NULL REFERENCES caves(id),
  user_id TEXT NOT NULL REFERENCES members(user_id),
  status TEXT NOT NULL CHECK (status IN ('creator','member','invited')),
  invited_at TEXT NOT NULL,
  joined_at TEXT,
  CHECK ((status = 'invited') = (joined_at IS NULL)),
  PRIMARY KEY (cave_id, user_id)
) STRICT;
CREATE UNIQUE INDEX cave_creator ON cave_members(cave_id) WHERE status = 'creator';
CREATE INDEX caves_by_member ON cave_members(user_id, cave_id);

CREATE TABLE cave_workspace_bindings (
  cave_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (cave_id, workspace_id),
  FOREIGN KEY (cave_id, user_id) REFERENCES cave_members(cave_id, user_id),
  FOREIGN KEY (workspace_id, device_id, user_id) REFERENCES workspaces(id, device_id, user_id)
) STRICT;
