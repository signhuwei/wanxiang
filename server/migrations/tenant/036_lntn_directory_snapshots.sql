CREATE TABLE lntn_directory_snapshots (
  device_id TEXT PRIMARY KEY REFERENCES devices(id),
  user_id TEXT NOT NULL REFERENCES members(user_id),
  snapshot_id TEXT NOT NULL,
  policy_epoch TEXT NOT NULL,
  root_name TEXT,
  captured_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  names_json TEXT NOT NULL
) STRICT;
