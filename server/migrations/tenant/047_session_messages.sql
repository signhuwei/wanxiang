CREATE TABLE session_messages (
  id TEXT PRIMARY KEY,
  from_session TEXT NOT NULL REFERENCES agent_sessions(id),
  from_user TEXT NOT NULL REFERENCES members(user_id),
  to_session TEXT NOT NULL REFERENCES agent_sessions(id),
  content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 4096),
  mentions_json TEXT NOT NULL DEFAULT '[]',
  read_at TEXT,
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE INDEX session_messages_inbox ON session_messages(to_session, created_at DESC, id);
