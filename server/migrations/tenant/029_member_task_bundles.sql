CREATE TABLE member_task_bundles (
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 4194304),
  issuer_downloaded_at TEXT,
  PRIMARY KEY (task_id, version),
  FOREIGN KEY (task_id, version) REFERENCES member_task_deliveries(task_id, version)
) STRICT;
