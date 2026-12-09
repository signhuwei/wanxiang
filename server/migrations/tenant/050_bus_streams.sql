-- P1 C-Si-Bus: delivery streams with assigned and resolved cursors (csi-bus-v0 §6).
-- last_assigned_seq is the highest sequence number allocated; last_resolved_seq
-- is the highest consecutive number whose queue obligation has ended (acked or
-- tombstoned). They advance independently: unresolved 41 does not block 42.
--
-- Rollback: drop table and restore from matching tenant backup.
CREATE TABLE bus_streams (
  device_id TEXT NOT NULL,
  gen INTEGER NOT NULL,
  last_assigned_seq INTEGER NOT NULL DEFAULT 0,
  last_resolved_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, gen)
) STRICT;
