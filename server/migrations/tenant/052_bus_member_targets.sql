-- P1 C-Si-Bus: member targets reuse member_tasks (csi-bus-v0 §3, §14).
-- bus_member_targets associates commands with member_tasks entries. The member
-- path does not use devices, streams, or sequences.
--
-- Rollback: drop table and restore from matching tenant backup.
CREATE TABLE bus_member_targets (
  command_id TEXT PRIMARY KEY REFERENCES bus_commands(id),
  member_id TEXT NOT NULL REFERENCES members(user_id),
  member_task_id TEXT NOT NULL REFERENCES member_tasks(id),
  delivered_at TEXT NOT NULL,
  claimed_at TEXT,
  UNIQUE (member_task_id)
) STRICT;
CREATE INDEX bus_member_targets_by_member ON bus_member_targets(member_id, delivered_at DESC);
