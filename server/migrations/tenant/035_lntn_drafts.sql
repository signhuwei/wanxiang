CREATE TABLE lntn_drafts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES members(user_id),
  assignee_id TEXT NOT NULL REFERENCES members(user_id) CHECK(owner_id <> assignee_id),
  cave_id TEXT REFERENCES caves(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  inspect_session_id TEXT REFERENCES agent_sessions(id),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  task_id TEXT UNIQUE REFERENCES member_tasks(id),
  create_key_hash TEXT,
  create_fingerprint TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id,create_key_hash),
  CHECK(inspect_session_id IS NULL OR cave_id IS NOT NULL)
) STRICT;
CREATE INDEX lntn_drafts_owner ON lntn_drafts(owner_id,updated_at DESC,id);
