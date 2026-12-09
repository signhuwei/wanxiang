-- P1 C-Si-Bus: commands and their deliveries (csi-bus-v0 §2, §4, §13).
-- A command is a single operation intent; command_id is signed by Server for
-- cross-device paths. UNIQUE(tenant_id, sender_id, op_key) enforces idempotency.
--
-- Rollback: drop tables and restore from matching tenant backup.
CREATE TABLE bus_commands (
  id TEXT PRIMARY KEY,                   -- cmd_
  tenant_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  op_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_json TEXT NOT NULL,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  workspace_id TEXT REFERENCES workspaces(id),
  cave_id TEXT REFERENCES caves(id),
  workflow_json TEXT,
  input_json TEXT NOT NULL,
  reply_to_json TEXT,
  reservation_id TEXT,
  expires_at TEXT NOT NULL,
  retry_of TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, sender_id, op_key)
) STRICT;
CREATE INDEX bus_commands_by_sender ON bus_commands(sender_id, created_at DESC);
CREATE INDEX bus_commands_by_space ON bus_commands(space_id, created_at DESC);

CREATE TABLE bus_deliveries (
  id TEXT PRIMARY KEY,                   -- tdl_
  command_id TEXT NOT NULL REFERENCES bus_commands(id),
  device_id TEXT NOT NULL,
  stream_gen INTEGER NOT NULL,
  stream_seq INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN
    ('queued','edge_received','session_received','failed','expired','cancelled','skipped')),
  attempt_outcome TEXT NOT NULL DEFAULT 'none'
    CHECK (attempt_outcome IN ('none','ok','uncertain','failed')),
  evidence_source TEXT CHECK (evidence_source IN
    ('hook','native_record','host_ack','device')),
  uncertain_reason TEXT,
  skip_reason TEXT,
  last_evidence_json TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (device_id, stream_gen, stream_seq),
  FOREIGN KEY (device_id, stream_gen) REFERENCES bus_streams(device_id, gen)
) STRICT;
CREATE INDEX bus_deliveries_by_command ON bus_deliveries(command_id);
CREATE INDEX bus_deliveries_by_stage ON bus_deliveries(device_id, stage);

CREATE TABLE bus_receipts (
  id TEXT PRIMARY KEY,
  target_delivery_id TEXT NOT NULL REFERENCES bus_deliveries(id),
  stage TEXT NOT NULL,
  source TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE (target_delivery_id, stage, evidence_hash)
) STRICT;
