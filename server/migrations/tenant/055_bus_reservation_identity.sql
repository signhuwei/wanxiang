-- C-Si-Bus §2.2: one reservation per command, in the existing idempotency ledger.
-- Rollback: DROP INDEX bus_reservations_by_command.
CREATE UNIQUE INDEX bus_reservations_by_command
  ON idempotency(json_extract(payload_json, '$.command_id'))
  WHERE scope='bus.reserve';
