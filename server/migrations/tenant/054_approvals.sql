-- P1 C-Si-Bus: approval handles for native tool requests (csi-bus-v0 §2, §3).
-- apr_ is a permanent handle signed by OneX, binding one native tool request.
-- The handle stays valid until the target ends, is revoked, or generation lapses.
--
-- Rollback: drop table and restore from matching tenant backup.
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,                   -- apr_
  install_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  native_request_id TEXT NOT NULL,
  run_id TEXT,
  generation INTEGER NOT NULL,
  request_revision INTEGER NOT NULL,
  decision TEXT CHECK (decision IN ('approved','rejected')),
  decided_by TEXT REFERENCES members(user_id),
  decided_at TEXT,
  effective_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (install_id, instance_id, native_request_id)
) STRICT;
CREATE INDEX approvals_by_instance ON approvals(instance_id, created_at DESC);
CREATE INDEX approvals_by_run ON approvals(run_id) WHERE run_id IS NOT NULL;
